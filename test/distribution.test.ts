// SPEC.md §3.10 and S16: the files a league deploys from. Each is read as text at transform
// time (test/raw.d.ts); the checks here are what a reader or a build would trip over.
import { describe, expect, it } from "vitest";
import devVarsExample from "../.dev.vars.example?raw";
import releaseWorkflow from "../.github/workflows/release.yml?raw";
import dockerfile from "../Dockerfile?raw";
import selfHosting from "../docs/self-hosting.md?raw";
import packageJson from "../package.json?raw";
import readme from "../README.md?raw";
import { HTTPS_RECIPES } from "../src/views/https-notice";

const REPO = "https://github.com/beerdie-app/beerdie-app";

// Markdown headings outside code fences, as [level, text].
function headings(markdown: string): [number, string][] {
  const found: [number, string][] = [];
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,6}) (.+?)\s*$/.exec(line);
    if (heading?.[1] && heading[2]) found.push([heading[1].length, heading[2]]);
  }
  return found;
}

// The anchor GitHub gives a heading: lower case, punctuation dropped, spaces to hyphens.
function githubAnchor(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

// The text under one `## ` heading, up to the next. Names are plain words, not patterns.
function section(markdown: string, name: string): string {
  const body = new RegExp(`^## ${name}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m");
  return body.exec(markdown)?.[1] ?? "";
}

// The text under one `### ` heading of a `## ` section, up to the next heading. Both
// Cloudflare and Docker have an "Updating", so the section is named.
function subsection(markdown: string, name: string, title: string): string {
  const text = section(markdown, name);
  const start = text.indexOf(`\n### ${title}\n`);
  if (start === -1) return "";
  const rest = text.slice(start + title.length + 6);
  const end = rest.search(/^#{2,3} /m);
  return end === -1 ? rest : rest.slice(0, end);
}

const paragraphs = (text: string): string[] => text.split(/\n\s*\n/);

describe("docs/self-hosting.md", () => {
  // The notice links to the doc on GitHub; a heading such as "HTTPS for Docker" would
  // get another anchor, and the link would open at the top of the file (S13's note).
  it("has the heading the passkeys-need-HTTPS notice links to", () => {
    const [page, fragment] = HTTPS_RECIPES.split("#");
    expect(page).toBe(`${REPO}/blob/main/docs/self-hosting.md`);
    const matching = headings(selfHosting).filter(([, text]) => githubAnchor(text) === fragment);
    expect(matching).toEqual([[2, "HTTPS"]]);
  });

  // SPEC.md §3.10: host pinning answers a rewritten Host with a redirect to PUBLIC_ORIGIN,
  // so every recipe must forward the original one, and say how.
  it("has the three HTTPS recipes, each saying how it forwards the original Host", () => {
    for (const title of ["Cloudflare Tunnel", "Caddy", "Tailscale Serve"]) {
      const text = subsection(selfHosting, "HTTPS", title);
      expect(text, title).not.toBe("");
      expect(text, title).toMatch(/original `Host`/);
      expect(text, title).toContain("PUBLIC_ORIGIN=https://");
    }
  });

  // SPEC.md §3.10 (changed 2026-12-23): a Cloudflare league fast-forwards its copy to a
  // release tag, as a Docker league runs a tagged image, and never takes main as it is.
  it("updates a Cloudflare league to a release tag, never to main", () => {
    expect(selfHosting).toContain("git fetch upstream --tags");
    expect(selfHosting).toMatch(/^git merge --ff-only v\d+\.\d+\.\d+$/m);
    expect(selfHosting).not.toMatch(/upstream[ /]main/);
  });

  it("updates a Docker league by its image tag", () => {
    expect(selfHosting).toMatch(/ghcr\.io\/beerdie-app\/beerdie-app:\d+\.\d+\.\d+/);
    expect(selfHosting).toContain("docker compose up -d");
  });

  // SPEC.md §3.10: the release signs each image's build provenance. A Docker league checks
  // it against this repository's release workflow and tag before pinning the digest.
  it("shows how to verify an image's signed provenance before pinning its digest", () => {
    expect(selfHosting).toContain(
      "gh attestation verify oci://ghcr.io/beerdie-app/beerdie-app@sha256:",
    );
    expect(selfHosting).toContain(
      "--signer-workflow beerdie-app/beerdie-app/.github/workflows/release.yml",
    );
    expect(selfHosting).toMatch(/--source-ref refs\/tags\/v\d+\.\d+\.\d+/);
  });

  // Moved here from S13's Done-when; SPEC.md §6 "Manual" walks through it.
  it("has the manual PWA checklist", () => {
    expect(headings(selfHosting).map(([, text]) => text)).toContain("PWA checklist");
  });

  // What the §6 manual Deploy run found (2026-12-27 to 2026-12-28; SPEC.md §3.10).
  describe("a Cloudflare league, as the Deploy run found it", () => {
    const cloudflare = section(selfHosting, "Cloudflare");
    const updating = subsection(selfHosting, "Cloudflare", "Updating");

    // A preview build runs a branch's code, such as a Dependabot pull request's, next to
    // the build's token (§4, trust boundary 7). Dependabot starts when the copy is made, so
    // clearing it comes before anything else, setup included.
    it("tells a league to clear Enable Preview Builds before setup", () => {
      const clear = cloudflare.indexOf("**Enable Preview Builds**");
      expect(clear).toBeGreaterThan(-1);
      expect(clear).toBeLessThan(cloudflare.indexOf("open `/setup`"));
    });

    // The token Workers Builds makes has Workers Scripts, KV and R2 edit for the whole
    // account, so the risk isn't only to the league.
    it("says the build token can change every Worker in the account", () => {
      expect(cloudflare).toMatch(/every Worker[^.]*in your Cloudflare account/);
    });

    it("tells a league on GitHub to turn off Actions in its copy", () => {
      expect(cloudflare).toContain("**Disable actions**");
    });

    // Workers Builds runs Node 24 and npm 10; package.json's engines asks for Node 26.
    it("says the EBADENGINE warning in the build log is expected", () => {
      expect(cloudflare).toContain("EBADENGINE");
    });

    // The Deploy copy has no .github/workflows/, so the first reset adds release.yml, and
    // GitHub refuses that push without the workflow scope.
    it("says the first reset adds the release workflow, and how to push it", () => {
      expect(updating).toContain(".github/workflows/release.yml");
      expect(updating).toContain("gh auth refresh -s workflow");
    });

    // The scope lets the token change workflows in every repository it can push to.
    it("says to drop the workflow scope once the push is done", () => {
      expect(updating).toContain("gh auth refresh -r workflow");
    });

    it("says every build's Worker name warning is expected", () => {
      expect(updating).toContain("Failed to match Worker name");
    });

    // A merged rename or Dependabot pull request gives the copy a commit of its own.
    it("says a merged pull request stops the fast-forward, and what to do then", () => {
      const paragraph = paragraphs(updating).find(
        (text) => text.includes("pull request") && text.includes("--ff-only"),
      );
      expect(paragraph).toBeDefined();
      expect(paragraph).toMatch(/reset/);
    });

    // Cloudflare doesn't document whether a deploy keeps a domain added in the dashboard.
    // Setup already names Domains & Routes, so the check is the Updating section's own.
    it("tells a custom-domain league to check its domain after each update", () => {
      expect(updating).toMatch(/custom domain/);
      expect(updating).toContain("**Settings → Domains & Routes**");
    });
  });
});

// SPEC.md §4, trust boundary 5: the export leaves the system, so the README says what it
// holds before anyone takes one.
it("the README warns that an export is personal data", () => {
  const paragraph = readme.split(/\n\s*\n/).find((text) => /\bexport\b/i.test(text)) ?? "";
  expect(paragraph).toMatch(/personal data/);
  expect(paragraph).toMatch(/every player's name/);
});

describe("Deploy to Cloudflare", () => {
  it("the README's button deploys this repository", () => {
    const button = /\[!\[Deploy to Cloudflare\]\(([^)]+)\)\]\(([^)]+)\)/.exec(readme);
    expect(button?.[1]).toBe("https://deploy.workers.cloudflare.com/button");
    expect(button?.[2]).toBe(`https://deploy.workers.cloudflare.com/?url=${REPO}`);
  });

  // The Deploy flow prompts for each secret named in .dev.vars.example, with the
  // description from package.json's `cloudflare.bindings` (SPEC.md §3.10).
  it("prompts for SETUP_TOKEN alone, with no value and a description", () => {
    const lines = devVarsExample.split("\n").filter((line) => line && !line.startsWith("#"));
    expect(lines).toEqual(["SETUP_TOKEN="]);
    const bindings = JSON.parse(packageJson).cloudflare?.bindings ?? {};
    expect(Object.keys(bindings)).toEqual(["SETUP_TOKEN"]);
    expect(bindings.SETUP_TOKEN.description).toContain("openssl rand -base64 32");
  });
});

// SPEC.md §3.10: the image runs workerd as a non-root user, stated in the Dockerfile
// rather than inherited, so a base image bump can't change it.
it("the image runs as a numeric non-root user", () => {
  const lines = dockerfile.split("\n");
  const from = lines.findLastIndex((line) => line.startsWith("FROM "));
  const users = lines.slice(from + 1).filter((line) => line.startsWith("USER "));
  expect(users).toHaveLength(1);
  const [uid, gid] = (users[0] ?? "").slice(5).trim().split(":");
  expect(uid).toMatch(/^[1-9]\d*$/);
  expect(gid).toMatch(/^[1-9]\d*$/);
});

// .claude/rules/ci.md, which zizmor doesn't hold it to in full: it accepts actions/* pinned
// by tag.
describe(".github/workflows/release.yml", () => {
  // Each job's text, by its id: the keys two spaces in under `jobs:`.
  const jobs = Object.fromEntries(
    releaseWorkflow
      .slice(releaseWorkflow.search(/^jobs:\n/m))
      .split(/^ {2}(?=[\w-]+:\n)/m)
      .slice(1)
      .map((job) => [job.slice(0, job.indexOf(":")), job]),
  );

  // A league's Cloudflare copy gets this file at its first update (docs/self-hosting.md),
  // and a fork gets it too. A v* tag there must not publish to that repository's GHCR.
  it("runs only in this repository, never in a league's copy or a fork", () => {
    for (const [id, job] of Object.entries(jobs)) {
      expect(job, id).toMatch(/^ {4}if: github\.repository == 'beerdie-app\/beerdie-app'$/m);
    }
  });

  it("runs on a v* tag push, with no permissions at the top level", () => {
    expect(releaseWorkflow).toMatch(/^on:\n {2}push:\n {4}tags: \["v\*"\]\n/m);
    expect(releaseWorkflow).toMatch(/^permissions: \{\}\n/m);
    expect(Object.keys(jobs)).toEqual(["build", "publish", "attest"]);
  });

  it("pins every action to a full commit SHA, with its version in a comment", () => {
    const uses = [...releaseWorkflow.matchAll(/uses: (.*)/g)].map(([, ref]) => ref);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/^actions\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it("checks out without persisting credentials", () => {
    const checkouts = releaseWorkflow.match(/uses: actions\/checkout@/g) ?? [];
    expect(checkouts).toHaveLength(2);
    expect(releaseWorkflow.match(/persist-credentials: false/g)).toHaveLength(2);
  });

  it("grants packages: write to the publish job alone", () => {
    expect(jobs.build).toMatch(/permissions:\n {6}contents: read\n {4}steps:/);
    // zizmor's pedantic persona wants each permission explained in a comment on its line.
    expect(jobs.publish).toMatch(
      /permissions:\n {6}contents: read(?: #[^\n]*)?\n {6}packages: write(?: #[^\n]*)?\n {4}steps:/,
    );
    expect(releaseWorkflow.match(/packages: write/g)).toHaveLength(1);
  });

  // .claude/rules/ci.md (amended 2026-12-23): id-token: write only on a job whose one step
  // signs attestations, so the token that gets a Sigstore certificate for this workflow
  // never reaches the job that builds and pushes the image.
  it("gives id-token: write to the attest job alone, whose only step signs", () => {
    expect(releaseWorkflow.match(/id-token: write/g)).toHaveLength(1);
    expect(jobs.attest).toMatch(
      /permissions:\n {6}id-token: write(?: #[^\n]*)?\n {6}attestations: write(?: #[^\n]*)?\n {4}steps:\n {6}- uses: actions\/attest@[0-9a-f]{40} # v[\d.]+\n/,
    );
    expect(jobs.attest?.match(/^ {6}- /gm)).toHaveLength(1);
    expect(jobs.attest).not.toContain("run:");
  });

  it("signs the digest the publish job pushed", () => {
    expect(jobs.attest).toContain("needs: publish");
    expect(jobs.attest).toMatch(/subject-digest: \$\{\{ needs\.publish\.outputs\.digest \}\}\n/);
    expect(jobs.publish).toMatch(
      /outputs:\n {6}digest: \$\{\{ steps\.push\.outputs\.digest \}\}\n/,
    );
  });

  it("pins the BuildKit image by digest, and builds for amd64 and arm64", () => {
    expect(releaseWorkflow).toMatch(/moby\/buildkit:v[\d.]+@sha256:[0-9a-f]{64}\n/);
    expect(releaseWorkflow).toContain("--platform linux/amd64,linux/arm64");
  });
});
