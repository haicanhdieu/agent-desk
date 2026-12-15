import type { RunnerTool } from '@agentdesk/plugin-sdk';

const VERSION = '1.135.0';
const DOWNLOADS = `https://gitlab.com/gitlab-org/cli/-/releases/v${VERSION}/downloads`;

/**
 * The `glab` CLI, installed into the runner at pod start with the connection's token in `GITLAB_TOKEN`. The version
 * and the checksums are those of the release's `checksums.txt` (gitlab-org/cli v1.135.0); a new version needs both
 * lines read from the release page again.
 */
export const glabRunnerTool: RunnerTool = {
  name: 'glab',
  version: VERSION,
  tokenEnv: 'GITLAB_TOKEN',
  artifacts: [
    {
      arch: 'amd64',
      url: `${DOWNLOADS}/glab_${VERSION}_linux_amd64.tar.gz`,
      sha256: '45d86ac243d76370c5c9e0bcd7766e4fe3096b842a871acf0736d94c8a9a6536',
    },
    {
      arch: 'arm64',
      url: `${DOWNLOADS}/glab_${VERSION}_linux_arm64.tar.gz`,
      sha256: '00420e2354523f5e587e45ee3b396a545d4cca3ab9f1c04b35b2ef5117c271e9',
    },
  ],
};
