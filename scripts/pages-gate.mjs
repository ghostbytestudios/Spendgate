import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Decide whether the Pages workflow should deploy.
 * A missing site (HTTP 404) skips the deploy. Any other problem fails the job
 * with a message, including a site whose source is not GitHub Actions.
 *
 * @param {number} status
 * @param {{ build_type?: unknown } | null | undefined} payload
 * @returns {{ deploy: boolean, fail: boolean, message: string }}
 */
export function decidePagesDeploy(status, payload) {
  if (status === 404) {
    return {
      deploy: false,
      fail: false,
      message:
        'GitHub Pages is not enabled for this repository, so the demo was not deployed. Turn Pages on under Settings → Pages and set the source to GitHub Actions.',
    };
  }
  if (status !== 200) {
    return {
      deploy: false,
      fail: true,
      message: `Could not read GitHub Pages settings (HTTP ${status}).`,
    };
  }
  const buildType = payload && typeof payload.build_type === 'string' ? payload.build_type : '';
  if (buildType !== 'workflow') {
    return {
      deploy: false,
      fail: true,
      message: `GitHub Pages is enabled, but the source is not GitHub Actions (build_type=${buildType || 'unknown'}). In Settings → Pages, set Source to GitHub Actions, then re-run this workflow.`,
    };
  }
  return { deploy: true, fail: false, message: '' };
}

/**
 * @param {string} message
 * @param {'error' | 'warning'} level
 */
function annotate(message, level) {
  const line = message.replaceAll('\n', ' ');
  console.log(`::${level}::${line}`);
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!repository || !token) {
    annotate('GITHUB_REPOSITORY and GH_TOKEN are required to check GitHub Pages.', 'error');
    process.exit(1);
  }
  const response = await fetch(`https://api.github.com/repos/${repository}/pages`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'spndr-pages-workflow',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  const text = await response.text();
  /** @type {{ build_type?: unknown } | null} */
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      if (response.status !== 404) {
        annotate(
          `Could not read GitHub Pages settings (HTTP ${response.status}). The response was not JSON.`,
          'error',
        );
        process.exit(1);
      }
    }
  }
  const decision = decidePagesDeploy(response.status, payload);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `enabled=${decision.deploy ? 'true' : 'false'}\n`);
  }
  if (decision.fail) {
    annotate(decision.message, 'error');
    process.exit(1);
  }
  if (!decision.deploy) {
    annotate(decision.message, 'warning');
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `## Pages demo was not deployed\n\n${decision.message}\n`,
      );
    }
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    annotate(`Could not read GitHub Pages settings. ${message}`, 'error');
    process.exit(1);
  });
}
