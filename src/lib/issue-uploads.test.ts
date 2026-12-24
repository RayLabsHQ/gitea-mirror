/**
 * Copies of GitHub uploads in mirrored issues and comments (#682).
 *
 * One fake stands in for github.com (which redirects an upload to a signed
 * storage link, and wants the token for a private repository), the storage
 * host, and the destination's API. No module mocks: http-client calls the
 * global fetch when a request is made, so each test swaps it. Other files mock
 * http-client and the listing helpers for the whole run, so this one runs in
 * its own process.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { Octokit } from "@octokit/rest";
import {
  attachmentTypeAllowed,
  createUploadCopier,
  describeUploadCounts,
  findGitHubUploads,
  gitLabUploadSource,
  giteaUploadSource,
  linkCopies,
  parseGitHubUpload,
  type DestinationAttachment,
} from "./issue-uploads";
import { createDefaultMetadataState, parseRepositoryMetadataState, serializeRepositoryMetadataState } from "./metadata-state";
import type { Config } from "@/types/config";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

const GITEA = "https://gitea.example.com";
const BASE = `${GITEA}/api/v1/repos/mirror/demo`;
const UUID_A = "ff16258e-80ed-432e-8619-cc0401f42feb";
const UUID_B = "f39a0c8e-a37d-4b80-8725-1a2f53666176";
const UPLOAD_A = `https://github.com/user-attachments/assets/${UUID_A}`;
const UPLOAD_B = `https://github.com/user-attachments/assets/${UUID_B}`;
const STORAGE = "https://github-production-user-asset-6210df.s3.amazonaws.com";
const origin = (url: string) => new URL(url).origin;
const GITHUB_TOKEN = "github-source-token";

const MIRROR_ACCOUNT = "mirror-bot";

interface FakeIssue {
  number: number;
  title: string;
  user?: { login: string };
  body: string;
  assets: DestinationAttachment[];
  updatedAt: number;
}

interface FakeComment {
  id: number;
  user?: { login: string };
  body: string;
  assets: DestinationAttachment[];
  updatedAt: number;
}

const FORGE = "https://forge.example.com";
const FORGE_TOKEN = "forge-source-token";

/** A file kept on the Forgejo source, served the way Forgejo serves attachments. */
interface FakeForgeFile {
  name: string;
  contentType?: string;
  /** Answer 404 unless the source's token comes along. */
  private?: boolean;
}

const GITLAB = "https://gitlab.example.com";
const GITLAB_TOKEN = "gitlab-source-token";

/** A file uploaded to a GitLab project, by its secret. */
interface FakeGitLabFile {
  /** Answer 404 unless the source's token comes along. */
  private?: boolean;
  /** GitLab before 17.4: no API route, and the web link serves the file. */
  oldGitLab?: boolean;
  /** The project it was uploaded to, by full path; `group/sub/demo` by default. */
  project?: string;
}

interface FakeUpload {
  status?: number;
  contentType?: string;
  bytes?: number;
  /** Answer 404 unless the token comes along, like a private repository. */
  private?: boolean;
}

function fakeWorld({
  uploads = {},
  forgeFiles = {},
  gitlabFiles = {},
  issues = [],
  comments = [],
  settings = { enabled: true, allowed_types: ".gif,.jpeg,.jpg,.mp4,.png,.txt,.zip", max_size: 100 },
  accountStatus = 200,
}: {
  uploads?: Record<string, FakeUpload>;
  forgeFiles?: Record<string, FakeForgeFile>;
  gitlabFiles?: Record<string, FakeGitLabFile>;
  issues?: FakeIssue[];
  comments?: FakeComment[];
  settings?: { enabled: boolean; allowed_types: string; max_size: number };
  /** What /user answers: 403 for a token without read:user. */
  accountStatus?: number;
}) {
  const requests: Array<{ method: string; url: string; authorization: string | null }> = [];
  let nextAttachment = 1;
  for (const item of [...issues, ...comments]) item.user ??= { login: MIRROR_ACCOUNT };
  const json = (data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json", ...headers } });

  const handler = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    requests.push({ method, url: url.toString(), authorization: headers.get("authorization") });

    if (url.host === "github.com") {
      const upload = uploads[url.pathname.split("/").pop()!];
      if (!upload || (upload.private && headers.get("authorization") !== `token ${GITHUB_TOKEN}`)) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(null, { status: 302, headers: { location: `${STORAGE}/1/${url.pathname.split("/").pop()}?sig=1` } });
    }
    if (url.origin === FORGE) {
      const file = forgeFiles[url.pathname.split("/").pop()!];
      if (!file || (file.private && headers.get("authorization") !== `token ${FORGE_TOKEN}`)) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(new Uint8Array(4), {
        status: 200,
        headers: {
          "content-type": file.contentType ?? "application/octet-stream",
          "content-disposition": `inline; filename="${file.name}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          "content-length": "4",
        },
      });
    }
    if (url.origin === GITLAB) {
      // gitlab.com hands uploads out through the API only; GitLab before
      // 17.4 has no such route and serves the web link.
      // A secret is only found in the project it was uploaded to.
      const api = url.pathname.match(/^\/api\/v4\/projects\/([^/]+)\/uploads\/([0-9a-f]+)\/[^/]+$/);
      const web = api ? null : url.pathname.match(/^\/(.+)\/uploads\/([0-9a-f]+)\/[^/]+$/);
      const match = api ?? web;
      const file = match ? gitlabFiles[match[2]] : undefined;
      const inProject = file && (api ? decodeURIComponent(api[1]) : web![1]) === (file.project ?? "group/sub/demo");
      const allowed = inProject && (!file.private || headers.get("authorization") === `Bearer ${GITLAB_TOKEN}`);
      if (!file || !allowed || Boolean(api) === Boolean(file.oldGitLab)) return new Response("Not Found", { status: 404 });
      return new Response(new Uint8Array(4), {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": "4" },
      });
    }
    if (url.origin === STORAGE) {
      const upload = uploads[url.pathname.split("/").pop()!]!;
      if (upload.status && upload.status !== 200) return new Response("nope", { status: upload.status });
      const bytes = upload.bytes ?? 4;
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { "content-type": upload.contentType ?? "image/png", "content-length": String(bytes) },
      });
    }
    if (url.origin !== GITEA) throw new Error(`unexpected request to ${url}`);

    const path = url.pathname;
    if (path === "/api/v1/settings/attachment") return json(settings);
    if (path === "/api/v1/user") {
      return accountStatus === 200 ? json({ login: MIRROR_ACCOUNT }) : new Response("{}", { status: accountStatus });
    }

    const since = url.searchParams.get("since");
    const fresh = <T extends { updatedAt: number }>(items: T[]) =>
      since ? items.filter((item) => item.updatedAt >= Date.parse(since)) : items;
    if (method === "GET" && path === `${BASE.replace(GITEA, "")}/issues`) {
      const page = Number(url.searchParams.get("page") ?? 1);
      const listed = fresh(issues);
      return json(page === 1 ? listed : [], { "x-total-count": String(listed.length) });
    }
    if (method === "GET" && path === `${BASE.replace(GITEA, "")}/issues/comments`) {
      const page = Number(url.searchParams.get("page") ?? 1);
      const listed = fresh(comments);
      return json(page === 1 ? listed : [], { "x-total-count": String(listed.length) });
    }

    const issueAssets = path.match(/\/issues\/(\d+)\/assets$/);
    const commentAssets = path.match(/\/issues\/comments\/(\d+)\/assets$/);
    const owner = issueAssets
      ? issues.find((issue) => issue.number === Number(issueAssets[1]))
      : commentAssets
        ? comments.find((comment) => comment.id === Number(commentAssets[1]))
        : undefined;
    if (owner && method === "GET") return json(owner.assets);
    if (owner && method === "POST") {
      await new Response(init.body).arrayBuffer();
      const uuid = `00000000-0000-4000-8000-${String(nextAttachment).padStart(12, "0")}`;
      const attachment = {
        id: nextAttachment++,
        name: url.searchParams.get("name")!,
        uuid,
        browser_download_url: `${GITEA}/attachments/${uuid}`,
      };
      owner.assets.push(attachment);
      return new Response(JSON.stringify(attachment), { status: 201 });
    }

    const issueEdit = path.match(/\/issues\/(\d+)$/);
    const commentEdit = path.match(/\/issues\/comments\/(\d+)$/);
    if (method === "GET" && (issueEdit || commentEdit)) {
      const found = issueEdit
        ? issues.find((issue) => issue.number === Number(issueEdit[1]))
        : comments.find((comment) => comment.id === Number(commentEdit![1]));
      return found ? json(found) : new Response("{}", { status: 404 });
    }
    if (method === "PATCH" && (issueEdit || commentEdit)) {
      const body = JSON.parse(String(init.body)).body as string;
      const target = issueEdit
        ? issues.find((issue) => issue.number === Number(issueEdit[1]))
        : comments.find((comment) => comment.id === Number(commentEdit![1]));
      target!.body = body;
      target!.updatedAt = Date.now();
      return json(target);
    }
    throw new Error(`unexpected ${method} ${url}`);
  };

  return { handler, requests, issues, comments };
}

const config = {
  giteaConfig: { url: GITEA, token: "gitea-token", defaultOwner: "mirror", uploadMaxSizeMb: 25 },
} as unknown as Partial<Config>;

const octokit = (token?: string) =>
  ({ auth: async () => (token ? { type: "token", token } : { type: "unauthenticated" }) }) as unknown as Octokit;

const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalWarn = console.warn;
const originalDebug = console.debug;
afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
  console.warn = originalWarn;
  console.debug = originalDebug;
});

/** Collects what the copier logs, by level. */
function captureLogs() {
  const lines = { debug: [] as string[], log: [] as string[], warn: [] as string[] };
  console.debug = (...args: unknown[]) => void lines.debug.push(args.join(" "));
  console.log = (...args: unknown[]) => void lines.log.push(args.join(" "));
  console.warn = (...args: unknown[]) => void lines.warn.push(args.join(" "));
  return lines;
}

async function copierFor(
  world: ReturnType<typeof fakeWorld>,
  options: { token?: string; maxMb?: number; isPrivate?: boolean } = {}
) {
  globalThis.fetch = world.handler as typeof fetch;
  return createUploadCopier({
    config: options.maxMb
      ? ({ giteaConfig: { ...config.giteaConfig, uploadMaxSizeMb: options.maxMb } } as unknown as Partial<Config>)
      : config,
    octokit: octokit(options.token),
    repository: { fullName: "octo/demo", isPrivate: options.isPrivate ?? false },
    giteaOwner: "mirror",
    giteaRepoName: "demo",
    fetchImpl: world.handler as typeof fetch,
  });
}

describe.skipIf(!isChild)("finding GitHub uploads", () => {
  it("knows the upload links and gives each a stable key", () => {
    expect(parseGitHubUpload(UPLOAD_A)).toEqual({ url: UPLOAD_A, key: UUID_A, hasExtension: false });
    expect(parseGitHubUpload(`https://github.com/octo/demo/assets/123/${UUID_B}`)).toMatchObject({
      key: UUID_B,
      repository: "octo/demo",
    });
    expect(parseGitHubUpload("https://github.com/user-attachments/files/17/crash%20log.txt")).toEqual({
      url: "https://github.com/user-attachments/files/17/crash%20log.txt",
      key: "17-crash-log.txt",
      hasExtension: true,
    });
    expect(
      parseGitHubUpload("https://user-images.githubusercontent.com/76732207/182021384-9a0e0f79-3b3a-4792-8c67-9ac2847a0127.png")?.key
    ).toBe("182021384-9a0e0f79-3b3a-4792-8c67-9ac2847a0127.png");
    // A full stop at the end of a sentence is not part of the link.
    expect(parseGitHubUpload(`${UPLOAD_A}.`)?.url).toBe(UPLOAD_A);
    expect(parseGitHubUpload("https://github.com/octo/demo/releases/download/v1/app.zip")).toBeNull();
    expect(parseGitHubUpload("https://raw.githubusercontent.com/octo/demo/main/logo.png")).toBeNull();
  });

  it("finds each upload once, and none inside code", () => {
    const text = [
      `![shot](${UPLOAD_A})`,
      `<img width="600" alt="x" src="${UPLOAD_A}" />`,
      "`" + UPLOAD_B + "`",
      "```",
      UPLOAD_B,
      "```",
      "https://private-user-images.githubusercontent.com/1/2-a.png?jwt=abc",
    ].join("\n");
    expect(findGitHubUploads(text).map((upload) => upload.key)).toEqual([UUID_A]);
  });

  it("links copies in images, HTML and bare links, and leaves code alone", () => {
    const text = `![shot](${UPLOAD_A})\n<img src="${UPLOAD_A}" />\nsee ${UPLOAD_A}.\n\`${UPLOAD_A}\``;
    expect(linkCopies(text, new Map([[UPLOAD_A, "/attachments/u1"]]))).toBe(
      `![shot](/attachments/u1)\n<img src="/attachments/u1" />\nsee /attachments/u1.\n\`${UPLOAD_A}\``
    );
  });

  it("follows the destination's allowed types", () => {
    expect(attachmentTypeAllowed([], ".exe", "application/octet-stream")).toBe(true);
    expect(attachmentTypeAllowed([".png", ".jpg"], ".png", "image/png")).toBe(true);
    expect(attachmentTypeAllowed([".png"], ".jpg", "image/jpeg")).toBe(false);
    expect(attachmentTypeAllowed(["image/*"], ".jpg", "image/jpeg")).toBe(true);
    expect(attachmentTypeAllowed(["*/*"], ".exe", "")).toBe(true);
  });
});

describe.skipIf(!isChild)("copying uploads", () => {
  const issue = (overrides: Partial<FakeIssue> = {}): FakeIssue => ({
    number: 1,
    title: "[GH-ISSUE #1] Crash",
    body: "",
    assets: [],
    updatedAt: Date.now(),
    ...overrides,
  });

  it("attaches the upload to the issue and links the copy, sending the token to github.com only", async () => {
    const world = fakeWorld({ uploads: { [UUID_A]: { private: true, contentType: "image/jpeg" } }, issues: [issue()] });
    const uploads = await copierFor(world, { token: GITHUB_TOKEN, isPrivate: true });

    const text = await uploads.rewrite(`Look: ![shot](${UPLOAD_A})`, { kind: "issue", number: 1, assets: [] });

    expect(world.issues[0].assets.map((asset) => asset.name)).toEqual([`${UUID_A}.jpg`]);
    expect(text).toBe(`Look: ![shot](/attachments/${world.issues[0].assets[0].uuid})`);
    const github = world.requests.find((request) => origin(request.url) === "https://github.com");
    const storage = world.requests.find((request) => origin(request.url) === STORAGE);
    expect(github?.authorization).toBe(`token ${GITHUB_TOKEN}`);
    expect(storage?.authorization).toBeNull();
    expect(uploads.counts).toMatchObject({ copied: 1, failed: 0 });
  });

  it("sends no token for a public repository, or for a link naming another repository", async () => {
    // Anyone can comment on a public repository: a link to a private upload
    // the token could read must not end up on the mirror.
    const world = fakeWorld({ uploads: { [UUID_A]: { private: true } }, issues: [issue()] });
    const publicCopier = await copierFor(world, { token: GITHUB_TOKEN, isPrivate: false });
    expect(await publicCopier.rewrite(UPLOAD_A, { kind: "issue", number: 1, assets: [] })).toBe(UPLOAD_A);

    const otherRepository = `https://github.com/someone/secret/assets/1/${UUID_A}`;
    const privateCopier = await copierFor(world, { token: GITHUB_TOKEN, isPrivate: true });
    expect(await privateCopier.rewrite(otherRepository, { kind: "issue", number: 1, assets: [] })).toBe(otherRepository);

    expect(world.requests.filter((request) => request.authorization === `token ${GITHUB_TOKEN}`)).toEqual([]);
    expect(world.issues[0].assets).toHaveLength(0);
  });

  it("maps an upload already copied without downloading it again", async () => {
    const world = fakeWorld({ uploads: { [UUID_A]: {} } });
    const uploads = await copierFor(world);
    const assets = [{ id: 9, name: `${UUID_A}.png`, uuid: "u9", browser_download_url: `${GITEA}/attachments/u9` }];

    const text = await uploads.rewrite(`<img src="${UPLOAD_A}">`, { kind: "issue", number: 1, assets });

    expect(text).toBe(`<img src="/attachments/u9">`);
    expect(world.requests).toHaveLength(0);
  });

  it("keeps the GitHub link for an upload over the size limit, without reading it", async () => {
    const world = fakeWorld({ uploads: { [UUID_A]: { bytes: 3 * 1024 * 1024 } }, issues: [issue()] });
    const uploads = await copierFor(world, { maxMb: 2 });

    const text = await uploads.rewrite(`![big](${UPLOAD_A})`, { kind: "issue", number: 1, assets: [] });

    expect(text).toBe(`![big](${UPLOAD_A})`);
    expect(world.issues[0].assets).toHaveLength(0);
    expect(uploads.counts).toMatchObject({ copied: 0, tooLarge: 1 });
  });

  it("keeps the link for a type the destination refuses, and for an upload GitHub no longer has", async () => {
    const world = fakeWorld({
      uploads: { [UUID_A]: { contentType: "image/webp" } },
      issues: [issue()],
      settings: { enabled: true, allowed_types: ".png,.jpg", max_size: 100 },
    });
    const uploads = await copierFor(world);

    const text = await uploads.rewrite(`![a](${UPLOAD_A}) ![b](${UPLOAD_B})`, { kind: "issue", number: 1, assets: [] });

    expect(text).toBe(`![a](${UPLOAD_A}) ![b](${UPLOAD_B})`);
    expect(world.requests.some((request) => request.method === "POST")).toBe(false);
    expect(uploads.counts).toMatchObject({ copied: 0, notAllowed: 1, gone: 1, failed: 0 });
  });

  it("counts files GitHub took down or cannot serve in one line, names each at debug, and does not try them again", async () => {
    const world = fakeWorld({
      uploads: { [UUID_A]: { status: 451 }, [UUID_B]: { status: 416 } },
      // Last changed a day ago, so only the first sweep lists it.
      issues: [issue({ body: `![a](${UPLOAD_A}) ![b](${UPLOAD_B})`, updatedAt: Date.now() - 86_400_000 })],
    });
    const logs = captureLogs();
    const state = createDefaultMetadataState();

    const uploads = await copierFor(world);
    await uploads.sweep(state);

    expect(world.issues[0].body).toBe(`![a](${UPLOAD_A}) ![b](${UPLOAD_B})`);
    expect(uploads.counts).toMatchObject({ copied: 0, takenDown: 1, broken: 1, failed: 0 });
    // Nothing to try again: GitHub gives the same answer next time.
    expect(state.uploadsRetry).toBeUndefined();
    expect(logs.warn).toEqual([]);
    expect(logs.log).toEqual([
      "[Uploads] 2 files stay linked to GitHub: 1 taken down by GitHub for legal reasons, 1 broken on GitHub itself. LOG_LEVEL=debug lists each file",
    ]);
    // Each link, with why, for whoever wants to open it on GitHub.
    expect(logs.debug).toContain(
      `[Uploads] Kept the GitHub link for ${UPLOAD_A}: GitHub took the file down for legal reasons, such as a DMCA notice (451)`
    );
    expect(logs.debug).toContain(
      `[Uploads] Kept the GitHub link for ${UPLOAD_B}: the file is broken on GitHub itself; GitHub answers 416 for it to everyone, browsers included`
    );

    // The next sync does not download them again, or say anything.
    world.requests.length = 0;
    logs.log.length = 0;
    await (await copierFor(world)).sweep(state);
    expect(world.requests.some((request) => origin(request.url) === "https://github.com")).toBe(false);
    expect([...logs.log, ...logs.warn]).toEqual([]);
  });

  it("copies nothing when the destination has attachments turned off", async () => {
    const world = fakeWorld({
      uploads: { [UUID_A]: {} },
      issues: [issue()],
      settings: { enabled: false, allowed_types: "", max_size: 0 },
    });
    const uploads = await copierFor(world);

    expect(await uploads.rewrite(UPLOAD_A, { kind: "issue", number: 1, assets: [] })).toBe(UPLOAD_A);
    expect(world.requests.every((request) => origin(request.url) === GITEA)).toBe(true);
  });
});

describe.skipIf(!isChild)("uploads from a Gitea or Forgejo source (#720)", () => {
  const forgeLink = (uuid: string) => `${FORGE}/attachments/${uuid}`;
  const issue = (): FakeIssue => ({ number: 1, title: "[GH-ISSUE #1] Crash", body: "", assets: [], updatedAt: Date.now() });

  async function forgeCopier(world: ReturnType<typeof fakeWorld>, isPrivate: boolean) {
    globalThis.fetch = world.handler as typeof fetch;
    return createUploadCopier({
      config,
      octokit: null,
      uploadsFrom: giteaUploadSource({ instanceUrl: FORGE, token: FORGE_TOKEN, isPrivate }),
      repository: { fullName: "acme/demo", isPrivate },
      giteaOwner: "mirror",
      giteaRepoName: "demo",
      fetchImpl: world.handler as typeof fetch,
    });
  }

  it("finds the source's attachments and GitHub uploads, in order, and none on other hosts or in code", () => {
    const source = giteaUploadSource({ instanceUrl: FORGE, token: FORGE_TOKEN, isPrivate: false });
    const found = source.find(
      `![a](${UPLOAD_A}) [log](${forgeLink(UUID_B)}) ${FORGE}/acme/demo/attachments/${UUID_A} ` +
        `https://other.example.com/attachments/${UUID_A} \`${forgeLink(UUID_A)}\``
    );
    expect(found.map((upload) => [upload.url, upload.key, upload.from])).toEqual([
      [UPLOAD_A, UUID_A, undefined],
      [forgeLink(UUID_B), UUID_B, "forge.example.com"],
      [`${FORGE}/acme/demo/attachments/${UUID_A}`, UUID_A, "forge.example.com"],
    ]);
    expect(source.name).toBe("forge.example.com");
  });

  it("copies an attachment, naming it from the file name Forgejo gives, with the token for a private repository only", async () => {
    const world = fakeWorld({
      forgeFiles: { [UUID_B]: { name: "eden_log.txt.old.zip", private: true } },
      issues: [issue()],
    });
    const uploads = await forgeCopier(world, true);
    const text = await uploads.rewrite(`[log](${forgeLink(UUID_B)})`, { kind: "issue", number: 1, assets: [] });
    expect(world.issues[0].assets.map((asset) => asset.name)).toEqual([`${UUID_B}.zip`]);
    expect(text).toBe(`[log](/attachments/${world.issues[0].assets[0].uuid})`);
    const forge = world.requests.find((request) => origin(request.url) === FORGE);
    expect(forge?.authorization).toBe(`token ${FORGE_TOKEN}`);

    // A public repository's links get no token, so a private file stays linked.
    const publicWorld = fakeWorld({ forgeFiles: { [UUID_B]: { name: "log.zip", private: true } }, issues: [issue()] });
    const lines = captureLogs();
    const publicCopier = await forgeCopier(publicWorld, false);
    expect(await publicCopier.rewrite(forgeLink(UUID_B), { kind: "issue", number: 1, assets: [] })).toBe(forgeLink(UUID_B));
    expect(publicWorld.requests.filter((request) => request.authorization === `token ${FORGE_TOKEN}`)).toEqual([]);
    expect(lines.debug.join("\n")).toContain(
      `Kept the forge.example.com link for ${forgeLink(UUID_B)}: forge.example.com has no file at this link`
    );
  });

  it("names the source in the summary line", () => {
    const summary = describeUploadCounts(
      { copied: 1, bytes: 2048, tooLarge: 0, notAllowed: 0, attachmentsOff: 0, gone: 1, takenDown: 0, broken: 0, failed: 0 },
      { destination: "Forgejo", source: "forge.example.com" }
    );
    expect(summary).toBe(
      "Copied 1 file uploaded on forge.example.com to Forgejo (2 KB). " +
        "1 file stays linked to forge.example.com: 1 no longer on forge.example.com. LOG_LEVEL=debug lists each file"
    );
  });
});

describe.skipIf(!isChild)("uploads from a GitLab source (#726)", () => {
  const SECRET_A = "0123456789abcdef0123456789abcdef";
  const SECRET_B = "fedcba9876543210fedcba9876543210";
  const projectLink = (secret: string, name: string) => `${GITLAB}/group/sub/demo/uploads/${secret}/${name}`;
  const issue = (): FakeIssue => ({ number: 1, title: "[GH-ISSUE #1] Crash", body: "", assets: [], updatedAt: Date.now() });
  const gitLabProject = { instanceUrl: GITLAB, project: "group/sub/demo", projectUrl: `${GITLAB}/group/sub/demo` };

  async function gitLabCopier(world: ReturnType<typeof fakeWorld>, isPrivate: boolean) {
    globalThis.fetch = world.handler as typeof fetch;
    return createUploadCopier({
      config,
      octokit: null,
      uploadsFrom: gitLabUploadSource({ ...gitLabProject, token: GITLAB_TOKEN, isPrivate }),
      repository: { fullName: "group/sub/demo", isPrivate },
      giteaOwner: "mirror",
      giteaRepoName: "demo",
      fetchImpl: world.handler as typeof fetch,
    });
  }

  it("finds the project's uploads and GitHub uploads, in order, to download from the project", () => {
    const source = gitLabUploadSource({ ...gitLabProject, project: "4321", token: GITLAB_TOKEN, isPrivate: false });
    const found = source.find(
      `![a](${projectLink(SECRET_A, "a.png")}) [b](${GITLAB}/-/project/42/uploads/${SECRET_B}/b%20c.zip) ![gh](${UPLOAD_A}) ` +
        `https://other.example.com/group/demo/uploads/${SECRET_A}/x.png \`${projectLink(SECRET_B, "code.png")}\``
    );
    // The addresses come from the mirrored project, whatever project the link names.
    expect(found.map((upload) => [upload.url, upload.key, upload.from, upload.downloadUrls])).toEqual([
      [
        projectLink(SECRET_A, "a.png"),
        SECRET_A,
        "gitlab.example.com",
        [`${GITLAB}/api/v4/projects/4321/uploads/${SECRET_A}/a.png`, projectLink(SECRET_A, "a.png")],
      ],
      [
        `${GITLAB}/-/project/42/uploads/${SECRET_B}/b%20c.zip`,
        SECRET_B,
        "gitlab.example.com",
        [`${GITLAB}/api/v4/projects/4321/uploads/${SECRET_B}/b%20c.zip`, projectLink(SECRET_B, "b%20c.zip")],
      ],
      [UPLOAD_A, UUID_A, undefined, undefined],
    ]);
    expect(source.name).toBe("gitlab.example.com");

    // An instance under a path keeps it in the API address.
    const nested = gitLabUploadSource({
      instanceUrl: "https://example.com/gitlab/",
      project: "group/demo",
      projectUrl: "https://example.com/gitlab/group/demo",
      token: "",
      isPrivate: false,
    });
    expect(nested.find(`https://example.com/gitlab/group/demo/uploads/${SECRET_A}/a.png`)[0].downloadUrls).toEqual([
      `https://example.com/gitlab/api/v4/projects/group%2Fdemo/uploads/${SECRET_A}/a.png`,
      `https://example.com/gitlab/group/demo/uploads/${SECRET_A}/a.png`,
    ]);
  });

  it("leaves alone a link whose file name is more than one plain path segment", () => {
    const source = gitLabUploadSource({ ...gitLabProject, token: GITLAB_TOKEN, isPrivate: true });
    for (const name of ["../../../../user", "%2e%2e%2f%2e%2e%2fuser", "..%2F..%2Fuser", "a/b.png", "%2E%2E", "x.png?private_token=1", "bad%E0%A4%A.png"]) {
      expect(source.find(projectLink(SECRET_A, name))).toEqual([]);
    }
    expect(source.find(projectLink(SECRET_A, "two%20words.png"))[0].downloadUrls?.[0]).toBe(
      `${GITLAB}/api/v4/projects/group%2Fsub%2Fdemo/uploads/${SECRET_A}/two%20words.png`
    );
  });

  it("looks a link into another project up in this one, so the token never fetches that project's files", async () => {
    const world = fakeWorld({ gitlabFiles: { [SECRET_A]: { private: true, project: "other/secret" } }, issues: [issue()] });
    const uploads = await gitLabCopier(world, true);
    const link = `${GITLAB}/other/secret/uploads/${SECRET_A}/plans.pdf`;
    expect(await uploads.rewrite(`[plans](${link})`, { kind: "issue", number: 1, assets: [] })).toBe(`[plans](${link})`);
    expect(world.issues[0].assets).toEqual([]);
    expect(world.requests.filter((request) => origin(request.url) === GITLAB).map((request) => request.url)).toEqual([
      `${GITLAB}/api/v4/projects/group%2Fsub%2Fdemo/uploads/${SECRET_A}/plans.pdf`,
      projectLink(SECRET_A, "plans.pdf"),
    ]);
  });

  it("copies an upload through the API, with the token for a private repository only", async () => {
    const world = fakeWorld({ gitlabFiles: { [SECRET_A]: { private: true } }, issues: [issue()] });
    const uploads = await gitLabCopier(world, true);
    const text = await uploads.rewrite(`![shot](${projectLink(SECRET_A, "shot.png")})`, { kind: "issue", number: 1, assets: [] });
    expect(world.issues[0].assets.map((asset) => asset.name)).toEqual([`${SECRET_A}.png`]);
    expect(text).toBe(`![shot](/attachments/${world.issues[0].assets[0].uuid})`);
    const download = world.requests.find((request) => origin(request.url) === GITLAB);
    expect(download?.url).toBe(`${GITLAB}/api/v4/projects/group%2Fsub%2Fdemo/uploads/${SECRET_A}/shot.png`);
    expect(download?.authorization).toBe(`Bearer ${GITLAB_TOKEN}`);

    // A public repository's links get no token, so a private file stays linked.
    const publicWorld = fakeWorld({ gitlabFiles: { [SECRET_A]: { private: true } }, issues: [issue()] });
    const publicCopier = await gitLabCopier(publicWorld, false);
    const link = projectLink(SECRET_A, "shot.png");
    expect(await publicCopier.rewrite(link, { kind: "issue", number: 1, assets: [] })).toBe(link);
    expect(publicWorld.requests.filter((request) => origin(request.url) === GITLAB && request.authorization)).toEqual([]);
  });

  it("falls back to the web link on GitLab before 17.4, which has no API route for uploads", async () => {
    const world = fakeWorld({ gitlabFiles: { [SECRET_B]: { oldGitLab: true } }, issues: [issue()] });
    const uploads = await gitLabCopier(world, false);
    const text = await uploads.rewrite(`[log](${projectLink(SECRET_B, "send.log.zip")})`, { kind: "issue", number: 1, assets: [] });
    expect(world.issues[0].assets.map((asset) => asset.name)).toEqual([`${SECRET_B}.zip`]);
    expect(text).toBe(`[log](/attachments/${world.issues[0].assets[0].uuid})`);
    expect(world.requests.filter((request) => origin(request.url) === GITLAB).map((request) => request.url)).toEqual([
      `${GITLAB}/api/v4/projects/group%2Fsub%2Fdemo/uploads/${SECRET_B}/send.log.zip`,
      projectLink(SECRET_B, "send.log.zip"),
    ]);
  });
});

describe.skipIf(!isChild)("the sweep", () => {
  it("copies the uploads of mirrored issues and comments, leaves other issues alone, and records the time", async () => {
    const now = Date.now();
    const world = fakeWorld({
      uploads: { [UUID_A]: {}, [UUID_B]: { contentType: "video/mp4" } },
      issues: [
        { number: 1, title: "[GH-ISSUE #1] Crash", body: `![a](${UPLOAD_A})`, assets: [], updatedAt: now },
        { number: 2, title: "Written on Gitea", body: `![a](${UPLOAD_A})`, assets: [], updatedAt: now },
      ],
      comments: [
        { id: 10, body: `<!-- gh-comment-id:5 -->\n@octo commented on GitHub:\n\n${UPLOAD_B}`, assets: [], updatedAt: now },
        { id: 11, body: `A comment written on Gitea ${UPLOAD_B}`, assets: [], updatedAt: now },
        // The markers alone are not enough: someone else wrote this one.
        {
          id: 12,
          user: { login: "someone" },
          body: `<!-- gh-comment-id:6 -->\n@octo commented on GitHub:\n\n${UPLOAD_B}`,
          assets: [],
          updatedAt: now,
        },
      ],
    });
    const uploads = await copierFor(world);
    const state = createDefaultMetadataState();

    await uploads.sweep(state);

    const [mirrored, local] = world.issues;
    expect(mirrored.body).toBe(`![a](/attachments/${mirrored.assets[0].uuid})`);
    expect(local.body).toBe(`![a](${UPLOAD_A})`);
    expect(local.assets).toHaveLength(0);
    const [mirroredComment, localComment, forgedComment] = world.comments;
    expect(mirroredComment.assets.map((asset) => asset.name)).toEqual([`${UUID_B}.mp4`]);
    expect(mirroredComment.body.endsWith(`/attachments/${mirroredComment.assets[0].uuid}`)).toBe(true);
    expect(localComment.assets).toHaveLength(0);
    expect(forgedComment.assets).toHaveLength(0);
    expect(forgedComment.body.endsWith(UPLOAD_B)).toBe(true);
    expect(state.uploadsCheckedAt).toBeString();

    // The next sweep only lists what changed since, less the margin.
    world.requests.length = 0;
    await uploads.sweep(state);
    const listings = world.requests.filter((request) => request.method === "GET" && request.url.includes("/issues"));
    expect(listings.length).toBeGreaterThan(0);
    expect(listings.every((request) => new URL(request.url).searchParams.has("since"))).toBe(true);
  });

  it("remembers an item whose copy failed and tries it again, though it has not changed", async () => {
    const uploads: Record<string, FakeUpload> = { [UUID_A]: { status: 500 } };
    const world = fakeWorld({
      uploads,
      issues: [{ number: 1, title: "[PR #1] Fix", body: `![a](${UPLOAD_A})`, assets: [], updatedAt: Date.now() - 86_400_000 }],
    });
    const state = createDefaultMetadataState();
    const logs = captureLogs();

    await (await copierFor(world)).sweep(state);

    expect(world.issues[0].body).toBe(`![a](${UPLOAD_A})`);
    expect(state.uploadsCheckedAt).toBeString();
    expect(state.uploadsRetry).toEqual({
      issues: [1],
      comments: [],
      waits: { i1: { attempts: 1, failedAt: expect.any(String), failures: [expect.any(String)] } },
    });
    expect(logs.warn).toEqual([
      "[Uploads] 1 file could not be copied this time because GitHub had a problem on its side (500 Internal Server Error); trying again later. Not reported before: " +
        `${UPLOAD_A}. LOG_LEVEL=debug lists each file`,
    ]);
    expect(logs.log).toEqual([]);
    expect(logs.debug).toContain(
      `[Uploads] Could not download ${UPLOAD_A}: GitHub had a problem on its side (500 Internal Server Error). Trying again later`
    );

    // A sweep right after leaves it alone while its wait lasts (#701): no
    // download, no warning, still on the list with the same wait.
    const firstWait = state.uploadsRetry!.waits!.i1;
    world.requests.length = 0;
    logs.warn.length = 0;
    await (await copierFor(world)).sweep(state);
    expect(world.requests.some((request) => request.url.includes(UUID_A))).toBe(false);
    expect(logs.warn).toEqual([]);
    expect(state.uploadsRetry).toEqual({ issues: [1], comments: [], waits: { i1: firstWait } });

    // The same failure an hour later is info; another reason is a warning again (#852).
    const hourAgo = new Date(Date.now() - 61 * 60_000).toISOString();
    const due = () => (state.uploadsRetry!.waits!.i1 = { ...state.uploadsRetry!.waits!.i1, attempts: 1, failedAt: hourAgo });
    due();
    await (await copierFor(world)).sweep(parseRepositoryMetadataState(serializeRepositoryMetadataState(state)));
    expect(logs.warn).toEqual([]);
    expect(logs.log).toHaveLength(1);
    uploads[UUID_A].status = 403;
    due();
    await (await copierFor(world)).sweep(state);
    expect(logs.warn).toHaveLength(1);

    // Then GitHub answers. The issue is older than the sweep's window, so
    // only the retry list brings it back.
    due();
    delete uploads[UUID_A].status;
    await (await copierFor(world)).sweep(state);

    expect(world.issues[0].body).toBe(`![a](/attachments/${world.issues[0].assets[0].uuid})`);
    expect(state.uploadsRetry).toBeUndefined();
  });

  it("waits out a rate limit, and leaves the rest for the next sync when it stays (#830)", async () => {
    const refused = { times: 1 };
    const uploads: Record<string, FakeUpload> = { [UUID_A]: {}, [UUID_B]: {} };
    const now = Date.now();
    const world = fakeWorld({
      uploads,
      issues: [
        { number: 1, title: "[PR #1] Fix", body: `![a](${UPLOAD_A})`, assets: [], updatedAt: now },
        { number: 2, title: "[PR #2] Fix", body: `![b](${UPLOAD_B})`, assets: [], updatedAt: now },
      ],
    });
    const answer = world.handler as typeof fetch;
    let asked = 0;
    world.handler = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).includes("user-attachments")) {
        asked += 1;
        if (refused.times-- > 0) return new Response("Slow down", { status: 429 });
      }
      return answer(input as string, init);
    }) as typeof world.handler;
    const logs = captureLogs();
    const state = createDefaultMetadataState();

    refused.times = Infinity;
    await (await copierFor(world)).sweep(state);
    // One file asked for until the waits run out, the other not at all.
    expect(asked).toBe(6);
    expect(logs.warn).toEqual([]);
    expect(logs.log).toContain("[Uploads] 2 files wait for the next sync because github.com is limiting requests");
    expect(state.uploadsRetry).toEqual({ issues: [1, 2], comments: [] });

    refused.times = 1;
    await (await copierFor(world)).sweep(state);
    expect(world.issues.every((item) => item.assets.length === 1)).toBe(true);
    expect(state.uploadsRetry).toBeUndefined();
  });
});

describe.skipIf(!isChild)("problems with the destination itself", () => {
  it("warns once that the token cannot read its account, not for every repository", async () => {
    const world = fakeWorld({ accountStatus: 403 });
    const logs = captureLogs();
    const state = createDefaultMetadataState();

    await (await copierFor(world)).sweep(state);
    await (await copierFor(world)).sweep(state);

    expect(logs.warn).toEqual([
      "[Uploads] Could not read which Gitea account the mirror writes with (403 Forbidden), so uploaded files in new issues and comments are not copied. The Gitea token needs the read:user scope. Trying again every sync",
    ]);
    expect(logs.debug.filter((line) => line.includes("read:user"))).toHaveLength(1);
    expect(state.uploadsCheckedAt).toBeUndefined();
  });
});

describe.skipIf(!isChild)("the summary line", () => {
  const none = { copied: 0, bytes: 0, tooLarge: 0, notAllowed: 0, attachmentsOff: 0, gone: 0, takenDown: 0, broken: 0, failed: 0 };

  it("says what was copied and why the rest stays on GitHub, in words", () => {
    expect(describeUploadCounts(none, { destination: "Gitea" })).toBeNull();
    expect(
      describeUploadCounts({ ...none, copied: 3, bytes: 1_500_000 }, { edited: 2, destination: "Forgejo" })
    ).toBe("Copied 3 files uploaded on GitHub to Forgejo (1.5 MB) and pointed 2 issues and comments at the copies");
    expect(
      describeUploadCounts(
        { ...none, copied: 1, bytes: 2048, gone: 1, tooLarge: 2, notAllowed: 1, failed: 3 },
        {
          destination: "Gitea",
          sizeLimit: "25 MB",
          failures: new Map([
            ["GitHub had a problem on its side (502 Bad Gateway)", 2],
            ["the download from GitHub stalled or took too long", 1],
          ]),
        }
      )
    ).toBe(
      "Copied 1 file uploaded on GitHub to Gitea (2 KB). 4 files stay linked to GitHub: 1 no longer on GitHub, " +
        "2 too large (over 25 MB), 1 of a type Gitea does not accept. 3 files could not be copied this time " +
        "(2 because GitHub had a problem on its side (502 Bad Gateway), 1 because the download from GitHub stalled or took too long); " +
        "trying again later. LOG_LEVEL=debug lists each file"
    );
    // Many at once: a few examples, one for each reason first.
    const files = (n: number, why: string) => Array.from({ length: n }, (_, i) => ({ what: `${why}-${i}`, why }));
    expect(
      describeUploadCounts(
        { ...none, failed: 300 },
        { destination: "Gitea", failures: new Map([["x", 299], ["y", 1]]), newFailures: [...files(299, "x"), ...files(1, "y")] }
      )
    ).toContain("Not reported before: x-0, y-0, x-1 and 297 more. ");
    expect(describeUploadCounts({ ...none, attachmentsOff: 1 }, { destination: "Gitea" })).toBe(
      "1 file stays linked to GitHub: 1 because attachments are turned off on Gitea. LOG_LEVEL=debug lists each file"
    );
    expect(describeUploadCounts(none, { destination: "Gitea", incomplete: true })).toBe(
      "Could not read every issue and comment on Gitea; looking again next sync"
    );
  });
});
