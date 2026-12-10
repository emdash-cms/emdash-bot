// A small GitHub REST client. Callers interpret status codes themselves so
// that reconciliation can tell "not found" and "already exists" apart from
// transport failures.

export class GitHubError extends Error {
	constructor(
		readonly status: number,
		readonly path: string,
		readonly body: string,
	) {
		super(`GitHub ${path} returned ${status}: ${body.slice(0, 300)}`);
		this.name = "GitHubError";
	}
}

export interface GitHubResponse<T> {
	readonly status: number;
	readonly data: T;
}

export class GitHubClient {
	constructor(
		private readonly baseUrl: string,
		private readonly token: () => Promise<string>,
		readonly repo: string,
	) {}

	async raw<T>(method: string, path: string, body?: unknown): Promise<GitHubResponse<T>> {
		const url = path.startsWith("http") ? path : `${this.baseUrl}${path}`;
		const token = await this.token();
		const response = await fetch(url, {
			method,
			headers: {
				...(token ? { authorization: `Bearer ${token}` } : {}),
				accept: "application/vnd.github+json",
				"content-type": "application/json",
				"user-agent": "emdash-bot-pi",
				"x-github-api-version": "2022-11-28",
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(30_000),
		});
		const textBody = await response.text();
		let data: unknown = textBody;
		try {
			data = textBody ? JSON.parse(textBody) : null;
		} catch {
			// Leave non-JSON bodies as text.
		}
		return { status: response.status, data: data as T };
	}

	async request<T>(
		method: string,
		path: string,
		body?: unknown,
		accept: readonly number[] = [],
	): Promise<T> {
		const response = await this.raw<T>(method, path, body);
		if ((response.status >= 200 && response.status < 300) || accept.includes(response.status))
			return response.data;
		throw new GitHubError(
			response.status,
			path,
			typeof response.data === "string" ? response.data : JSON.stringify(response.data),
		);
	}

	/**
	 * A GitHub Actions job's log as text (a check run's id is its job id). The
	 * API answers with a redirect to short-lived storage, fetched without the token.
	 */
	async jobLog(jobId: number): Promise<string | null> {
		const token = await this.token();
		const response = await fetch(`${this.baseUrl}${this.repoPath(`/actions/jobs/${jobId}/logs`)}`, {
			headers: {
				...(token ? { authorization: `Bearer ${token}` } : {}),
				accept: "application/vnd.github+json",
				"user-agent": "emdash-bot-pi",
				"x-github-api-version": "2022-11-28",
			},
			redirect: "manual",
			signal: AbortSignal.timeout(30_000),
		});
		const location = response.headers.get("location");
		if (response.status >= 300 && response.status < 400 && location) {
			const log = await fetch(location, { signal: AbortSignal.timeout(60_000) });
			return log.ok ? log.text() : null;
		}
		if (response.status === 404 || response.status === 410) return null;
		if (!response.ok) throw new GitHubError(response.status, "job log", await response.text());
		return response.text();
	}

	repoPath(suffix: string): string {
		return `/repos/${this.repo}${suffix}`;
	}

	/** A check run's annotations: where code scanners such as CodeQL report what they found. */
	async checkAnnotations(checkRunId: number): Promise<
		Array<{
			path: string;
			line: number;
			endLine: number;
			level: string;
			title: string;
			message: string;
		}>
	> {
		type Annotation = {
			path: string;
			start_line: number;
			end_line?: number | null;
			annotation_level: string;
			title?: string | null;
			message: string;
		};
		const annotations: Annotation[] = [];
		// GitHub caps a page at 50 annotations; read up to 500.
		for (let page = 1; page <= 10; page++) {
			const batch = await this.request<Annotation[]>(
				"GET",
				this.repoPath(`/check-runs/${checkRunId}/annotations?per_page=50&page=${page}`),
			);
			annotations.push(...batch);
			if (batch.length < 50) break;
		}
		return annotations.map((a) => ({
			path: a.path,
			line: a.start_line,
			endLine: a.end_line ?? a.start_line,
			level: a.annotation_level,
			title: a.title ?? "",
			message: a.message,
		}));
	}

	async branchHead(branch: string): Promise<string | null> {
		const response = await this.raw<{ object?: { sha?: string } }>(
			"GET",
			this.repoPath(`/git/ref/heads/${encodeURIComponent(branch).replace(/%2F/g, "/")}`),
		);
		if (response.status === 404) return null;
		if (response.status !== 200)
			throw new GitHubError(response.status, "branch ref", JSON.stringify(response.data));
		return response.data.object?.sha ?? null;
	}

	async commitTree(sha: string): Promise<string> {
		const commit = await this.request<{ tree: { sha: string } }>(
			"GET",
			this.repoPath(`/git/commits/${sha}`),
		);
		return commit.tree.sha;
	}
}
