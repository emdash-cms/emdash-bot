// Slice 4: review findings drive repair, checks are classified on the exact
// head, readiness needs current-head evidence, and the branch is never
// force-pushed.

import { afterEach, describe, expect, it } from "vite-plus/test";
import {
	type Bot,
	BOT,
	FIX_GREETING,
	REPO,
	REPO_ID,
	REVIEWER,
	assignIssue,
	authorRuns,
	fixScript,
	issueCaseId,
	startBot,
} from "../harness.ts";

let bot: Bot | undefined;
afterEach(async () => {
	await bot?.dispose();
	bot = undefined;
});

const REVISED = {
	path: "greet.js",
	content: 'module.exports = (name = "friend") => "Hello, " + name + "!";\n',
};

const twoRoundScript = {
	rounds: [
		{
			steps: [
				{ tool: "write", args: FIX_GREETING },
				{
					tool: "submit_candidate",
					args: {
						resolves: "fully",
						title: "fix: punctuate the greeting",
						summary: "Punctuation.",
					},
				},
			],
		},
		{
			steps: [
				{ tool: "write", args: REVISED },
				{ tool: "reply", args: { body: "Added a default name." } },
				{
					tool: "submit_candidate",
					args: {
						resolves: "fully",
						title: "fix: punctuate the greeting",
						summary: "Punctuation and a default name.",
					},
				},
			],
		},
	],
};

function review(
	number: number,
	commit: string,
	block: unknown,
	state = "COMMENTED",
	id = Math.floor(Math.random() * 1e9),
) {
	return {
		action: "submitted",
		sender: { login: REVIEWER },
		pull_request: { id: 9000 + number, number },
		review: {
			id,
			user: { login: REVIEWER },
			commit_id: commit,
			state,
			body: `Looks mostly fine.\n\n\`\`\`emdash-review-findings\n${JSON.stringify(block)}\n\`\`\`\n`,
		},
	};
}

function checkRun(
	bot: Bot,
	number: number,
	branch: string,
	sha: string,
	name: string,
	conclusion: string,
	summary = "",
	id = Math.floor(Math.random() * 1e9),
	app = "github-actions",
) {
	bot.github.checkRuns.push({
		id,
		name,
		head_sha: sha,
		status: "completed",
		conclusion,
		output: { title: null, summary, text: null },
	});
	return bot.webhook("check_run", {
		action: "completed",
		sender: { login: "github-actions[bot]" },
		check_run: {
			id,
			name,
			head_sha: sha,
			status: "completed",
			conclusion,
			output: { title: "", summary, text: "" },
			app: { slug: app },
			check_suite: { head_branch: branch },
			pull_requests: [{ number }],
		},
	});
}

async function publishedCount(bot: Bot, caseId: string, count: number) {
	return bot.waitFor(`${count} publication(s)`, async () => {
		const r = await bot.inspect(caseId);
		return r.publications.filter((p: any) => p.state === "pr-ensured").length >= count ? r : null;
	});
}

async function statusIs(bot: Bot, caseId: string, status: string) {
	return bot.waitFor(`status ${status}`, async () => {
		const s = await bot.ops(`cases/${caseId}/status`);
		return s.status === status ? s : null;
	});
}

describe("review repair and asynchronous CI", () => {
	it("repairs a COMMENTED review with green CI and reaches readiness only on reviewed, checked head", async () => {
		bot = await startBot();
		const caseId = issueCaseId(31);
		const branch = "emdash-bot/issue-31";
		await bot.webhook("issues", assignIssue({ issueId: 31, number: 31, script: twoRoundScript }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head1 = bot.github.head(REPO, branch)!;
		await checkRun(bot, pr, branch, head1, "test", "success");
		await statusIs(bot, caseId, "candidate-published");

		await bot.webhook(
			"pull_request_review",
			review(pr, head1, {
				version: 1,
				reviewedCommit: head1,
				findings: [
					{
						id: "F1",
						severity: "major",
						path: "greet.js",
						line: 1,
						title: "Missing default",
						body: "Handle a missing name.",
					},
				],
			}),
		);
		const second = await publishedCount(bot, caseId, 2);
		const head2 = bot.github.head(REPO, branch)!;
		expect(head2).not.toBe(head1);
		expect(bot.github.git(REPO, ["rev-parse", `${head2}^`])).toBe(head1); // fast-forward, no force push
		expect(second.reviews[0]).toMatchObject({ structured: true, actionable: 1, commit: head1 });

		// The green check on the old head does not validate the new commit.
		const waiting = await statusIs(bot, caseId, "waiting-for-checks");
		expect(waiting.requiredChecks[0].state).toBe("missing");

		await checkRun(bot, pr, branch, head2, "test", "success");
		await statusIs(bot, caseId, "candidate-published"); // the new head has no review yet
		await bot.webhook(
			"pull_request_review",
			review(
				pr,
				head2,
				{
					version: 1,
					reviewedCommit: head2,
					findings: [],
					dispositions: [{ id: "F1", status: "resolved" }],
				},
				"APPROVED",
			),
		);
		await bot.ops(`cases/${caseId}/resume`, { body: {} });
		const ready = await statusIs(bot, caseId, "ready-for-human");
		expect(ready.humanApproval).toBe("required");
		const record = await bot.inspect(caseId);
		expect(record.reviews.at(-1)).toMatchObject({ commit: head2, state: "APPROVED" });
		// Assignment, the COMMENTED review and the approval each reached the author.
		expect(authorRuns(record)).toHaveLength(3);
		// The bot's own check run tracks the status on each head and never reaches the author.
		const check = await bot.waitFor("status check succeeds", async () =>
			bot!.github.statusChecks.find(
				(c) => c.head_sha === head2 && c.status === "completed" && c.conclusion === "success",
			),
		);
		expect(check).toMatchObject({
			name: "EmDash bot",
			output: { title: "Ready for human review" },
		});
		expect(
			bot.github.statusChecks
				.filter((c) => c.head_sha === head1)
				.every((c) => c.status === "completed" && c.conclusion === "neutral"),
		).toBe(true);
	});

	it("does not request code repair for administrative, infrastructure, stale or skipped checks", async () => {
		bot = await startBot();
		const caseId = issueCaseId(32);
		const branch = "emdash-bot/issue-32";
		await bot.webhook("issues", assignIssue({ issueId: 32, number: 32, script: twoRoundScript }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, branch)!;
		await checkRun(
			bot,
			pr,
			branch,
			head,
			"PR Maintenance",
			"failure",
			"GitHub API returned 502 Bad Gateway",
		);
		await checkRun(
			bot,
			pr,
			branch,
			head,
			"test",
			"failure",
			"Error: HTTP 502 Bad Gateway while downloading dependencies",
		);
		await checkRun(bot, pr, branch, bot.baseCommit, "test", "failure", "assertion failed");
		// A workflow skipped on this head is evidence only, never a message to the author.
		await checkRun(bot, pr, branch, head, "Build", "skipped", "");
		const status = await statusIs(bot, caseId, "needs-human");
		expect(status.reasons.join(" ")).toContain("infrastructure");
		const record = await bot.inspect(caseId);
		const classes = record.verifications
			.filter((v: any) => v.kind === "workflow")
			.map((v: any) => v.classification);
		expect(classes).toEqual(expect.arrayContaining(["administrative", "infrastructure", "stale"]));
		// Past the check settle period: nothing was batched up for the author.
		await new Promise((r) => setTimeout(r, 1500));
		const evidence = await bot.ops(`cases/${caseId}/evidence`);
		expect(JSON.stringify(evidence.transcript)).not.toContain("## Checks failed");
		expect(authorRuns(record)).toHaveLength(1);
		expect(record.candidates).toHaveLength(1);
	});

	it("reaches readiness on an approved head when the repository requires no checks", async () => {
		bot = await startBot({
			repositories: [{ id: REPO_ID, fullName: REPO, requiredChecks: [] }],
		});
		const caseId = issueCaseId(36);
		await bot.webhook("issues", assignIssue({ issueId: 36, number: 36, script: fixScript() }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, "emdash-bot/issue-36")!;
		await bot.webhook(
			"pull_request_review",
			review(pr, head, { version: 1, reviewedCommit: head, findings: [] }, "APPROVED"),
		);
		const ready = await statusIs(bot, caseId, "ready-for-human");
		expect(ready.requiredChecks).toEqual([]);
	});

	it("counts a review of the parent of a format-only push, but not of a maintainer's push", async () => {
		const FORMATTER = "emdashbot[bot]";
		bot = await startBot({
			repositories: [
				{
					id: REPO_ID,
					fullName: REPO,
					requiredChecks: [],
					formatCommit: { author: FORMATTER, message: "style: format" },
				},
			],
		});
		const caseId = issueCaseId(39);
		const branch = "emdash-bot/issue-39";
		// The second, empty round answers the branch-update messages.
		const script = { rounds: [...fixScript().rounds, { steps: [] }] };
		await bot.webhook("issues", assignIssue({ issueId: 39, number: 39, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const reviewed = bot.github.head(REPO, branch)!;
		const push = (before: string, after: string, sender: string) =>
			bot!.webhook("pull_request", {
				action: "synchronize",
				sender: { login: sender },
				before,
				after,
				pull_request: { id: 9000 + pr, number: pr, head: { ref: branch, sha: after } },
			});

		const formatted = bot.github.commitFiles(
			REPO,
			branch,
			{ "greet.js": `${FIX_GREETING.content}\n` },
			"style: format",
			false,
			FORMATTER,
		);
		await push(reviewed, formatted, FORMATTER);
		await bot.waitFor("format push recorded", async () => {
			const r = await bot!.inspect(caseId);
			return r.log.some((e: any) => e.type === "branch.formatted") ? r : null;
		});
		await bot.webhook(
			"pull_request_review",
			review(pr, reviewed, { version: 1, reviewedCommit: reviewed, findings: [] }, "APPROVED"),
		);
		const ready = await statusIs(bot, caseId, "ready-for-human");
		expect(ready.head).toBe(formatted);
		expect(ready.review.commit).toBe(reviewed);

		const edited = bot.github.commitFiles(REPO, branch, { "notes.md": "x\n" }, "style: format");
		await push(formatted, edited, "maintainer");
		const moved = await statusIs(bot, caseId, "candidate-published");
		expect(moved.head).toBe(edited);
		expect(moved.reviewedHead).toBe(false);
	});

	it("merges the default branch to resolve a conflict, and publishes a merge commit", async () => {
		bot = await startBot({ repositories: [{ id: REPO_ID, fullName: REPO, requiredChecks: [] }] });
		const caseId = issueCaseId(40);
		const branch = "emdash-bot/issue-40";
		const RESOLVED = {
			path: "greet.js",
			content: 'module.exports = (name) => "Hi, " + name + "!";\n',
		};
		const script = {
			rounds: [
				...fixScript().rounds,
				{
					steps: [
						{ tool: "merge_default_branch", args: {} },
						{ tool: "write", args: RESOLVED },
						{
							tool: "submit_candidate",
							args: {
								resolves: "fully",
								title: "fix: punctuate the greeting",
								summary: "Merged main.",
							},
						},
					],
				},
			],
		};
		await bot.webhook("issues", assignIssue({ issueId: 40, number: 40, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const published = bot.github.head(REPO, branch)!;
		const main = bot.github.commitFiles(
			REPO,
			"main",
			{ "greet.js": 'module.exports = (name) => "Hi " + name;\n' },
			"chore: shorten the greeting",
		);
		// Any event refreshes the pull request; GitHub now reports a conflict.
		await checkRun(bot, pr, branch, published, "lint", "success");

		const second = await publishedCount(bot, caseId, 2);
		const merged = await bot.waitFor("merge recorded", async () => {
			const r = await bot!.inspect(caseId);
			return r.log.find((e: any) => e.type === "default-branch.merged") ?? null;
		});
		expect(merged.data).toMatchObject({
			defaultHead: main,
			upToDate: false,
			conflicts: ["greet.js"],
		});
		const head = bot.github.head(REPO, branch)!;
		expect(second.publications.at(-1).commitSha).toBe(head);
		const parents = bot.github.git(REPO, ["rev-list", "--parents", "-n", "1", head]).split(" ");
		expect(parents.slice(1)).toEqual([published, main]);
		expect(bot.github.show(REPO, head, "greet.js")).toBe(RESOLVED.content.trimEnd());
		// The merge publishes only the change itself: main's commit is a parent, not part of the diff.
		expect(bot.github.git(REPO, ["diff", "--name-only", main, head])).toBe("greet.js");
	});

	it("updates its checkout from the branch to build on a maintainer's push", async () => {
		bot = await startBot({ repositories: [{ id: REPO_ID, fullName: REPO, requiredChecks: [] }] });
		const caseId = issueCaseId(41);
		const branch = "emdash-bot/issue-41";
		const script = {
			rounds: [
				...fixScript().rounds,
				{
					steps: [
						{ tool: "update_from_branch", args: {} },
						{ tool: "write", args: REVISED },
						{
							tool: "submit_candidate",
							args: { resolves: "fully", title: "fix: greeting", summary: "Default name." },
						},
					],
				},
			],
		};
		await bot.webhook("issues", assignIssue({ issueId: 41, number: 41, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const published = bot.github.head(REPO, branch)!;
		const pushed = bot.github.commitFiles(
			REPO,
			branch,
			{ "helper.js": "module.exports = 1;\n" },
			"feat: add a helper",
		);
		await bot.webhook("pull_request", {
			action: "synchronize",
			sender: { login: "maintainer" },
			before: published,
			after: pushed,
			pull_request: { id: 9000 + pr, number: pr, head: { ref: branch, sha: pushed } },
		});
		const second = await publishedCount(bot, caseId, 2);
		const updated = await bot.waitFor("branch update recorded", async () => {
			const r = await bot!.inspect(caseId);
			return r.log.find((e: any) => e.type === "branch.updated") ?? null;
		});
		expect(updated.data).toMatchObject({ head: pushed, upToDate: false, conflicts: [] });
		const head = bot.github.head(REPO, branch)!;
		expect(second.publications.at(-1).commitSha).toBe(head);
		// Built on the push in the checkout, not rebuilt onto it at publication.
		expect(second.candidates.at(-1).sourceBaseCommit).toBe(pushed);
		expect(bot.github.git(REPO, ["rev-parse", `${head}^`])).toBe(pushed);
		expect(bot.github.show(REPO, head, "helper.js")).toBe("module.exports = 1;");
		expect(bot.github.git(REPO, ["diff", "--name-only", pushed, head])).toBe("greet.js");
	});

	it("adopts a maintainer's push that already holds the candidate, instead of stopping", async () => {
		bot = await startBot({ repositories: [{ id: REPO_ID, fullName: REPO, requiredChecks: [] }] });
		const caseId = issueCaseId(42);
		const branch = "emdash-bot/issue-42";
		const script = {
			rounds: [
				...fixScript().rounds,
				{
					steps: [
						{ tool: "merge_default_branch", args: {} },
						{
							tool: "submit_candidate",
							args: { resolves: "fully", title: "fix: greeting", summary: "Merged main." },
						},
					],
				},
			],
		};
		await bot.webhook("issues", assignIssue({ issueId: 42, number: 42, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const published = bot.github.head(REPO, branch)!;
		const main = bot.github.commitFiles(REPO, "main", { "notes.md": "x\n" }, "docs: notes");
		// The maintainer merges main by hand, as the bot is about to.
		const tree = bot.github.git(REPO, ["merge-tree", "--write-tree", published, main]);
		const identity = {
			GIT_AUTHOR_NAME: "Maintainer",
			GIT_AUTHOR_EMAIL: "m@example.com",
			GIT_COMMITTER_NAME: "Maintainer",
			GIT_COMMITTER_EMAIL: "m@example.com",
		};
		const merge = bot.github.git(
			REPO,
			["commit-tree", tree, "-p", published, "-p", main, "-m", "Merge branch 'main'"],
			{ env: identity },
		);
		bot.github.git(REPO, ["update-ref", `refs/heads/${branch}`, merge]);
		await bot.webhook("pull_request", {
			action: "synchronize",
			sender: { login: "maintainer" },
			before: published,
			after: merge,
			pull_request: { id: 9000 + pr, number: pr, head: { ref: branch, sha: merge } },
		});
		const second = await publishedCount(bot, caseId, 2);
		expect(second.publications.at(-1).commitSha).toBe(merge);
		expect(bot.github.head(REPO, branch)).toBe(merge);
		expect(second.log.some((e: any) => e.type === "publication.adopted")).toBe(true);
		expect(second.handoff).toBeFalsy();
	});

	it("labels the issue and PR awaiting the reporter when ready, with area labels from changed paths", async () => {
		bot = await startBot({
			repositories: [
				{
					id: REPO_ID,
					fullName: REPO,
					requiredChecks: [],
					areaLabels: { "greet.js": "area/core" },
				},
			],
		});
		const caseId = issueCaseId(38);
		await bot.webhook("issues", assignIssue({ issueId: 38, number: 38, script: fixScript() }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, "emdash-bot/issue-38")!;
		await bot.webhook(
			"pull_request_review",
			review(pr, head, { version: 1, reviewedCommit: head, findings: [] }, "APPROVED"),
		);
		await statusIs(bot, caseId, "ready-for-human");
		await bot.waitFor("labels", async () => {
			const issue = bot!.github.labels.get(38);
			const pull = bot!.github.labels.get(pr);
			return (
				issue?.has("triage/awaiting-reporter") &&
				pull?.has("triage/awaiting-reporter") &&
				pull.has("area/core")
			);
		});
	});

	it("counts a commented review that asks for nothing as a clean review, keeping the author asleep", async () => {
		bot = await startBot({
			repositories: [{ id: REPO_ID, fullName: REPO, requiredChecks: [] }],
		});
		const caseId = issueCaseId(37);
		await bot.webhook("issues", assignIssue({ issueId: 37, number: 37, script: fixScript() }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, "emdash-bot/issue-37")!;
		await bot.webhook(
			"pull_request_review",
			review(pr, head, { version: 1, reviewedCommit: head, findings: [] }, "APPROVED"),
		);
		await statusIs(bot, caseId, "ready-for-human");
		const before = authorRuns(await bot.inspect(caseId)).length;
		await bot.webhook("pull_request_review", {
			action: "submitted",
			sender: { login: REVIEWER },
			pull_request: { id: 9000 + pr, number: pr },
			review: {
				id: 3737,
				user: { login: REVIEWER },
				commit_id: head,
				state: "COMMENTED",
				body: "Looks good, no further changes needed.",
			},
		});
		await bot.waitFor("review ignored", async () => {
			const r = await bot!.inspect(caseId);
			return r.log.some((e: any) => e.type === "review.nothing-asked") ? r : null;
		});
		await new Promise((r) => setTimeout(r, 1000));
		const status = await bot.ops(`cases/${caseId}/status`);
		expect(status.status).toBe("ready-for-human");
		expect(authorRuns(await bot.inspect(caseId))).toHaveLength(before);
	});

	it("is ready when the reviewer's only review of the head is a clean comment", async () => {
		bot = await startBot({
			repositories: [{ id: REPO_ID, fullName: REPO, requiredChecks: [] }],
		});
		const caseId = issueCaseId(38);
		await bot.webhook("issues", assignIssue({ issueId: 38, number: 38, script: fixScript() }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, "emdash-bot/issue-38")!;
		await bot.webhook("pull_request_review", {
			action: "submitted",
			sender: { login: REVIEWER },
			pull_request: { id: 9000 + pr, number: pr },
			review: {
				id: 3838,
				user: { login: REVIEWER },
				commit_id: head,
				state: "COMMENTED",
				body: "Both earlier findings are addressed; looks good.",
			},
		});
		const ready = await statusIs(bot, caseId, "ready-for-human");
		expect(ready.review.commit).toBe(head);
	});

	it("lists failing check run ids, and the author reads a job log with ci_log", async () => {
		bot = await startBot();
		const caseId = issueCaseId(35);
		const branch = "emdash-bot/issue-35";
		const script = {
			rounds: [
				twoRoundScript.rounds[0],
				{
					steps: [
						{ tool: "ci_log", args: { checkRunId: 4242, lines: 20 } },
						{ tool: "write", args: REVISED },
						{
							tool: "submit_candidate",
							args: { resolves: "fully", title: "fix: greeting", summary: "Repair." },
						},
					],
				},
			],
		};
		await bot.webhook("issues", assignIssue({ issueId: 35, number: 35, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, branch)!;
		const noise = Array.from({ length: 40 }, (_, i) => `install step ${i}`);
		bot.github.jobLogs.set(
			4242,
			[...noise, "FAIL test.js", "AssertionError: expected greeting"].join("\n"),
		);
		await checkRun(bot, pr, branch, head, "Backend Tests", "failure", "", 4242);
		await publishedCount(bot, caseId, 2);
		const evidence = await bot.ops(`cases/${caseId}/evidence`);
		const transcript = JSON.stringify(evidence.transcript);
		expect(transcript).toContain("Check run: 4242");
		// CI conclusions belong in the plan; a reply only when a maintainer must act.
		expect(transcript).toContain("Record your conclusion in the work plan");
		expect(transcript).toContain("only when a maintainer has to act");
		const logResult = evidence.transcript
			.flatMap((e: any) => e.model ?? [])
			.find((m: any) => m.role === "toolResult" && m.toolName === "ci_log");
		expect(JSON.stringify(logResult.content)).toContain("AssertionError: expected greeting");
		expect(JSON.stringify(logResult.content)).toContain("[last 20 of 42 lines]");
		expect(JSON.stringify(logResult.content)).not.toContain("install step 0\\n");
	});

	it("lets the author re-run a check it judges flaky, at most twice per head", async () => {
		bot = await startBot();
		const caseId = issueCaseId(43);
		const branch = "emdash-bot/issue-43";
		const script = {
			rounds: [
				twoRoundScript.rounds[0],
				{
					steps: [
						{ tool: "rerun_check", args: { checkRunId: 4444 } },
						{ tool: "rerun_check", args: { checkRunId: 4444 } },
						{ tool: "rerun_check", args: { checkRunId: 4444 } },
						{ tool: "handoff", args: { reason: "flaky test", nextAction: "look at it" } },
					],
				},
			],
		};
		bot.github.allowJobReruns = true;
		await bot.webhook("issues", assignIssue({ issueId: 43, number: 43, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, branch)!;
		await checkRun(bot, pr, branch, head, "Backend Tests", "failure", "", 4444);
		await bot.waitFor("handoff", async () => {
			const r = await bot!.inspect(caseId);
			return r.log.some((e: any) => e.type === "handoff") ? r : null;
		});
		expect(bot.github.jobReruns).toEqual([4444, 4444]);
		const evidence = await bot.ops(`cases/${caseId}/evidence`);
		const results = evidence.transcript
			.flatMap((e: any) => e.model ?? [])
			.filter((m: any) => m.role === "toolResult" && m.toolName === "rerun_check")
			.map((m: any) => JSON.stringify(m.content));
		expect(results[0]).toContain("re-run 1 of 2");
		expect(results[2]).toContain("already been re-run 2 times");
	});

	it("gives ci_log a check run's annotations when the check has no log", async () => {
		bot = await startBot();
		const caseId = issueCaseId(36);
		const branch = "emdash-bot/issue-36";
		const script = {
			rounds: [
				twoRoundScript.rounds[0],
				{
					steps: [
						{ tool: "ci_log", args: { checkRunId: 4343 } },
						{ tool: "write", args: REVISED },
						{
							tool: "submit_candidate",
							args: { resolves: "fully", title: "fix: greeting", summary: "Repair." },
						},
					],
				},
			],
		};
		await bot.webhook("issues", assignIssue({ issueId: 36, number: 36, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, branch)!;
		bot.github.annotations.set(4343, [
			{
				path: "greet.test.js",
				start_line: 193,
				annotation_level: "failure",
				message: "'https://example.com' may be followed by an arbitrary host name.",
			},
		]);
		await checkRun(bot, pr, branch, head, "CodeQL", "failure", "1 high", 4343);
		await publishedCount(bot, caseId, 2);
		const evidence = await bot.ops(`cases/${caseId}/evidence`);
		const logResult = evidence.transcript
			.flatMap((e: any) => e.model ?? [])
			.find((m: any) => m.role === "toolResult" && m.toolName === "ci_log");
		expect(JSON.stringify(logResult.content)).toContain(
			"greet.test.js:193 [failure] 'https://example.com' may be followed by an arbitrary host name.",
		);
	});

	it("tells the author about a neutral code scanning check and lists its alerts", async () => {
		bot = await startBot();
		const caseId = issueCaseId(44);
		const branch = "emdash-bot/issue-44";
		const script = {
			rounds: [
				twoRoundScript.rounds[0],
				{
					steps: [
						{ tool: "code_scanning_alerts", args: {} },
						{ tool: "handoff", args: { reason: "alerts read", nextAction: "fix them" } },
					],
				},
			],
		};
		await bot.webhook("issues", assignIssue({ issueId: 44, number: 44, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, branch)!;
		bot.github.annotations.set(4545, [
			{
				path: "greet.js",
				start_line: 80,
				end_line: 84,
				annotation_level: "warning",
				title: "Shell command built from environment values",
				message: "This shell command depends on an uncontrolled absolute path.",
			},
		]);
		await checkRun(
			bot,
			pr,
			branch,
			head,
			"CodeQL",
			"neutral",
			"1 medium",
			4545,
			"github-advanced-security",
		);
		await bot.waitFor("handoff", async () => {
			const r = await bot!.inspect(caseId);
			return r.log.some((e: any) => e.type === "handoff") ? r : null;
		});
		const evidence = await bot.ops(`cases/${caseId}/evidence`);
		const transcript = JSON.stringify(evidence.transcript);
		expect(transcript).toContain("## Code scanning alerts on");
		expect(transcript).toContain("Check run: 4545");
		expect(transcript).toContain("code scanning alerts (neutral");
		const result = evidence.transcript
			.flatMap((e: any) => e.model ?? [])
			.find((m: any) => m.role === "toolResult" && m.toolName === "code_scanning_alerts");
		const text = JSON.stringify(result.content);
		expect(text).toContain("CodeQL (check run 4545, succeeded)");
		expect(text).toContain("greet.js:80-84 [warning] Shell command built from environment values");
		expect(text).toContain("uncontrolled absolute path");
	});

	it("does not wake the author for a neutral check without code scanning alerts", async () => {
		bot = await startBot();
		const caseId = issueCaseId(45);
		const branch = "emdash-bot/issue-45";
		await bot.webhook("issues", assignIssue({ issueId: 45, number: 45, script: twoRoundScript }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, branch)!;
		// CodeQL neutral with no alerts in changed code, and a neutral check from another app.
		await checkRun(
			bot,
			pr,
			branch,
			head,
			"CodeQL",
			"neutral",
			"",
			4646,
			"github-advanced-security",
		);
		await checkRun(bot, pr, branch, head, "Lint", "neutral", "", 4747);
		await new Promise((r) => setTimeout(r, 1500));
		const record = await bot.inspect(caseId);
		const evidence = await bot.ops(`cases/${caseId}/evidence`);
		const transcript = JSON.stringify(evidence.transcript);
		expect(transcript).not.toContain("## Code scanning alerts");
		expect(transcript).not.toContain("## Checks failed");
		expect(authorRuns(record)).toHaveLength(1);
	});

	it("ends the case when its issue closes after its pull request already closed", async () => {
		bot = await startBot();
		const caseId = issueCaseId(37);
		await bot.webhook("issues", assignIssue({ issueId: 37, number: 37, script: twoRoundScript }));
		const first = await publishedCount(bot, caseId, 1);
		const pull = bot.github.pulls.find((p) => p.number === first.publications[0].prNumber)!;
		const closeIssue = () =>
			bot!.webhook("issues", {
				action: "closed",
				sender: { login: "maintainer" },
				issue: { id: 37, number: 37 },
			});
		// While the pull request is open, closing the issue leaves the case to it.
		await closeIssue();
		expect((await bot.inspect(caseId)).state).toBe("active");
		pull.state = "closed";
		pull.merged_at = new Date().toISOString();
		await closeIssue();
		await bot.waitFor("terminal", async () =>
			(await bot!.inspect(caseId)).state === "terminal" ? true : null,
		);
	});

	it("sends code failures on the current head to the author, which repairs them", async () => {
		bot = await startBot();
		const caseId = issueCaseId(33);
		const branch = "emdash-bot/issue-33";
		const script = {
			rounds: [
				twoRoundScript.rounds[0],
				{
					steps: [
						{ tool: "write", args: REVISED },
						{
							tool: "submit_candidate",
							args: { resolves: "fully", title: "fix: greeting", summary: "Repair." },
						},
					],
				},
			],
		};
		await bot.webhook("issues", assignIssue({ issueId: 33, number: 33, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, branch)!;
		await checkRun(bot, pr, branch, head, "test", "failure", "AssertionError: expected greeting");
		await checkRun(bot, pr, branch, head, "test", "failure", "AssertionError: expected greeting");
		await publishedCount(bot, caseId, 2);
		const record = await bot.inspect(caseId);
		// Both failures reached the author as one message; it repaired once.
		expect(authorRuns(record)).toHaveLength(2);
	});

	it("preserves a maintainer commit that lands before the revision is published", async () => {
		bot = await startBot();
		const caseId = issueCaseId(34);
		const branch = "emdash-bot/issue-34";
		await bot.webhook("issues", assignIssue({ issueId: 34, number: 34, script: twoRoundScript }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head1 = bot.github.head(REPO, branch)!;
		const maintainer = bot.github.commitFiles(
			REPO,
			branch,
			{ "README.md": "# widgets\n\nMaintainer note.\n" },
			"docs: maintainer note",
		);
		await bot.webhook(
			"pull_request_review",
			review(pr, head1, {
				version: 1,
				reviewedCommit: head1,
				findings: [
					{ id: "F1", severity: "major", title: "Missing default", body: "Handle a missing name." },
				],
			}),
		);
		const record = await publishedCount(bot, caseId, 2);
		const head = bot.github.head(REPO, branch)!;
		bot.github.git(REPO, ["merge-base", "--is-ancestor", maintainer, head]);
		expect(bot.github.show(REPO, head, "README.md")).toContain("Maintainer note.");
		expect(bot.github.show(REPO, head, "greet.js")).toBe(REVISED.content.trimEnd());
		const integrated = record.candidates.at(-1);
		expect(integrated.origin).toBe("integration");
		expect(integrated.sourceBaseCommit).toBe(maintainer);
		expect(record.log.some((e: any) => e.type === "candidate.integrated")).toBe(true);
	});

	it("asks the author to rebuild when a maintainer commit conflicts with the revision", async () => {
		bot = await startBot();
		const caseId = issueCaseId(35);
		const branch = "emdash-bot/issue-35";
		await bot.webhook("issues", assignIssue({ issueId: 35, number: 35, script: twoRoundScript }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head1 = bot.github.head(REPO, branch)!;
		const maintainer = bot.github.commitFiles(
			REPO,
			branch,
			{ "greet.js": "module.exports = (n) => `Hi, ${n}!`;\n" },
			"fix: maintainer rewrite",
		);
		await bot.webhook(
			"pull_request_review",
			review(pr, head1, {
				version: 1,
				reviewedCommit: head1,
				findings: [{ id: "F1", severity: "major", title: "Missing default", body: "x" }],
			}),
		);
		const status = await statusIs(bot, caseId, "changes-required");
		expect(status.reasons.join(" ")).toContain("does not apply cleanly");
		expect(status.nextAction).toBe("the bot will rebuild its change on the current branch head");
		expect(bot.github.head(REPO, branch)).toBe(maintainer);
		await bot.waitFor("the author is told to rebuild", async () => {
			const evidence = await bot!.ops(`cases/${caseId}/evidence`);
			return JSON.stringify(evidence.transcript).includes("## Publication stopped") || null;
		});
	});

	it("inspects an existing check run when its callback was lost", async () => {
		bot = await startBot();
		const caseId = issueCaseId(36);
		const branch = "emdash-bot/issue-36";
		await bot.webhook("issues", assignIssue({ issueId: 36, number: 36, script: twoRoundScript }));
		await publishedCount(bot, caseId, 1);
		const head = bot.github.head(REPO, branch)!;
		bot.github.checkRuns.push({
			id: 777,
			name: "test",
			head_sha: head,
			status: "completed",
			conclusion: "success",
			output: { title: null, summary: null, text: null },
		});
		await bot.ops(`cases/${caseId}/resume`, { body: {} });
		const record = await bot.waitFor("reconciled check", async () => {
			const r = await bot!.inspect(caseId);
			return r.verifications.some((v: any) => v.id === "check:777") ? r : null;
		});
		expect(record.verifications.filter((v: any) => v.id === "check:777")).toHaveLength(1);
		expect(record.log.some((e: any) => e.type === "check.reconciled")).toBe(true);
	});

	it("reports accurately when cancellation lands after a commit was created", async () => {
		bot = await startBot();
		const caseId = issueCaseId(37);
		const branch = "emdash-bot/issue-37";
		await bot.ops(`cases/${caseId}/faults`, { body: { boundary: "after-commit-created" } });
		await bot.webhook("issues", assignIssue({ issueId: 37, number: 37, script: twoRoundScript }));
		await bot.waitFor("fault", async () =>
			(await bot!.inspect(caseId)).log.some((e: any) => e.type === "fault.injected"),
		);
		await bot.webhook("issues", {
			action: "unassigned",
			sender: { login: "maintainer" },
			assignee: { login: BOT },
			issue: { id: 37, number: 37 },
		});
		await new Promise((r) => setTimeout(r, 3000));
		const record = await bot.inspect(caseId);
		expect(record.state).toBe("cancelled");
		const receipt = record.publications.at(-1);
		const head = bot.github.head(REPO, branch);
		if (head === null) expect(["superseded", "commit-created"]).toContain(receipt.state);
		else expect(receipt.commitSha).toBe(head);
		if (receipt.state !== "pr-ensured") expect(bot.github.pulls).toHaveLength(0);
	});
});

describe("adopted pull request revision", () => {
	it("adopts a PR, reads the reviewer's existing review and repairs it on the same branch", async () => {
		bot = await startBot();
		const branch = "fix/greeting";
		bot.github.git(REPO, ["update-ref", `refs/heads/${branch}`, bot.baseCommit]);
		const candidate = bot.github.commitFiles(
			REPO,
			branch,
			{ "greet.js": FIX_GREETING.content },
			"fix: punctuation (incomplete)",
		);
		const script = {
			rounds: [
				{
					steps: [
						{ tool: "write", args: REVISED },
						{ tool: "reply", args: { body: "Default added." } },
						{
							tool: "submit_candidate",
							args: {
								resolves: "fully",
								title: "fix: greeting",
								summary: "Adds the default name.",
							},
						},
					],
				},
			],
		};
		const pull = bot.github.openPull(
			branch,
			"fix: greeting",
			`Original change.\n\n\`\`\`scripted-author\n${JSON.stringify(script)}\n\`\`\`\n`,
		);
		bot.github.reviews.push({
			pr: pull.number,
			id: 4242,
			user: { login: REVIEWER },
			commit_id: candidate,
			state: "COMMENTED",
			body: `\`\`\`emdash-review-findings\n${JSON.stringify({ findings: [{ id: "F1", severity: "needs_fixing", title: "Missing default", body: "Handle a missing name." }] })}\n\`\`\``,
		});
		await bot.webhook("pull_request", {
			action: "labeled",
			sender: { login: "maintainer" },
			label: { name: "emdash-bot" },
			pull_request: {
				id: pull.id,
				number: pull.number,
				title: pull.title,
				body: pull.body,
				user: { login: "contributor" },
				head: { ref: branch, sha: candidate, repo: { id: 1001 } },
			},
		});
		const caseId = `1001-pr-${pull.id}`;
		const record = await bot.waitFor("repair published", async () => {
			const r = await bot!.inspect(caseId);
			return r.publications?.some((p: any) => p.state === "pr-ensured") ? r : null;
		});
		const head = bot.github.head(REPO, branch)!;
		expect(bot.github.git(REPO, ["rev-parse", `${head}^`])).toBe(candidate);
		expect(bot.github.show(REPO, head, "greet.js")).toBe(REVISED.content.trimEnd());
		expect(bot.github.pulls).toHaveLength(1);
		expect(record.reviews[0]).toMatchObject({ reviewId: "4242", structured: true });
		expect(record.candidates[0].expectedBranchHead).toBe(candidate);
	});
});

describe("inline-only reviews", () => {
	it("starts repair for a COMMENTED review whose feedback is only inline", async () => {
		bot = await startBot();
		const caseId = issueCaseId(38);
		await bot.webhook("issues", assignIssue({ issueId: 38, number: 38, script: twoRoundScript }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = first.publications[0].prNumber;
		const head = bot.github.head(REPO, "emdash-bot/issue-38")!;
		bot.github.reviewComments.push({
			reviewId: 777,
			id: 55,
			path: "greet.js",
			line: 1,
			body: "Handle a missing name.",
		});
		await bot.webhook("pull_request_review", {
			action: "submitted",
			sender: { login: REVIEWER },
			pull_request: { id: 9038, number: pr },
			review: { id: 777, user: { login: REVIEWER }, commit_id: head, state: "COMMENTED", body: "" },
		});
		const second = await publishedCount(bot, caseId, 2);
		expect(second.reviews.find((r: any) => r.reviewId === "777")).toMatchObject({
			structured: false,
			actionable: 1,
		});
		const message = second.log.find(
			(e: any) => e.type === "review.recorded" && e.data.review === 777,
		);
		expect(message.data.comments).toBe(1);
		const status = await bot.ops(`cases/${caseId}/status`);
		expect(status.status).not.toBe("ready-for-human");
	});
});

describe("pull requests that only partly resolve their issue", () => {
	it("links without closing, and relinks when a later candidate fully resolves it", async () => {
		bot = await startBot();
		const caseId = issueCaseId(41);
		const script = {
			rounds: [
				{
					steps: [
						{ tool: "write", args: FIX_GREETING },
						{
							tool: "submit_candidate",
							args: {
								resolves: "partly",
								remaining: "A default name when none is given.",
								title: "fix: punctuate the greeting, closes #41",
								summary: "Punctuation only. Fixes #41.",
								description: "## What does this PR do?\n\nPunctuation. Resolves: #41\n\nCloses #",
							},
						},
					],
				},
				{
					steps: [
						{ tool: "write", args: REVISED },
						{
							tool: "submit_candidate",
							args: {
								resolves: "fully",
								title: "fix: punctuate the greeting",
								summary: "Punctuation and a default name.",
							},
						},
					],
				},
			],
		};
		await bot.webhook("issues", assignIssue({ issueId: 41, number: 41, script }));
		const first = await publishedCount(bot, caseId, 1);
		const pr = bot.github.pulls.find((p) => p.number === first.publications[0].prNumber)!;
		const closing = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s*#41\b/i;
		expect(pr.body).not.toMatch(closing);
		expect(pr.title).not.toMatch(closing);
		expect(pr.body).toContain(
			"Part of #41. This pull request does not fully resolve it; still to do: A default name when none is given.",
		);
		const head1 = bot.github.head(REPO, "emdash-bot/issue-41")!;
		expect(bot.github.git(REPO, ["log", "-1", "--format=%B", head1])).not.toMatch(closing);

		await bot.webhook(
			"pull_request_review",
			review(pr.number, head1, {
				version: 1,
				reviewedCommit: head1,
				findings: [
					{
						id: "F1",
						severity: "major",
						path: "greet.js",
						line: 1,
						title: "Missing default",
						body: "Handle a missing name.",
					},
				],
			}),
		);
		await publishedCount(bot, caseId, 2);
		expect(pr.body).toContain("Closes #41");
		expect(pr.body).not.toContain("Part of #41");
		expect(pr.body).toContain("emdash-bot:case=");
	});
});
