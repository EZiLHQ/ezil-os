# OpenCode editor extension

The image installs the official `sst-dev.opencode` VSIX as a built-in Code
extension. Its commands launch the separately pinned OpenCode CLI from
`worker/Dockerfile`. The extension does not configure a model provider.

- Upstream source: https://github.com/anomalyco/opencode/tree/v1.0.0/sdks/vscode
- Official Open VSX distribution: https://open-vsx.org/extension/sst-dev/opencode/1.0.0
- VSIX URL: https://open-vsx.org/api/sst-dev/opencode/1.0.0/file/sst-dev.opencode-1.0.0.vsix
- VSIX SHA-256: `ddec815ab9a4a481b351e1ea297996688a443d9ac02cb21b7d9b423ce315e0c4`
- License: MIT, from https://github.com/anomalyco/opencode/blob/v1.0.0/LICENSE

The VSIX is version 1.0.0; the CLI npm package is version 1.19.0. The built-in
extension is outside the ephemeral user extension directory, so fresh and
restored profiles see it without changing saved extension selections.
