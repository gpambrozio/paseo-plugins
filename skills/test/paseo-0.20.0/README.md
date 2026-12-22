# Paseo 0.20.0 Markdown preparation (test fixture)

These seven files are copied unchanged from [getpaseo/paseo](https://github.com/getpaseo/paseo) at
commit `9859141ab5edeee07ab516303b527d9da64e7d6a`, the commit the `v0.20.0` tag points at, from
`packages/app/src/`:

| File | SHA-256 |
| --- | --- |
| `src/components/markdown/source.ts` | `2f8a73650ec4cb340a2fec3d11d1b3ad865465333b369bd4fc6a51185dbafdea` |
| `src/components/markdown/html.ts` | `7e745728b79f51ca61d496b5ac0a20c7c0c35f488c19cbd2dd24ba5187b61117` |
| `src/components/markdown/math.ts` | `3e85d0c40226be579380603b8da27d99a73a77ab4ae22d3130b773da6d7cb19a` |
| `src/components/markdown/block-scan.ts` | `7484938eef938e66ba88fe8337dbd7d29b69d428f6c258c66d780ea6688ae6c1` |
| `src/assistant-file-links/parse.ts` | `c7a4a08d253de068b79a628796a6aee473fdf47e8744a953b353c3e2e28c0251` |
| `src/assistant-file-links/extensions.ts` | `c150264f519cc53a45195fcdfe5519b69d395839cee52ccc8a9ef0ad1a6eb386` |
| `src/utils/path.ts` | `c6f480cb78071a64a618b428fab1d9dc630eca901244ec8473efa5d2c54ee3e2` |

They are used only by the skills plugin's tests (`../paseo-markdown.ts`), which run Paseo's own
`prepareMarkdownSource` and `classifyAssistantFileLink` on the plugin's output. They are not part
of the published package and are excluded from type checking.

Paseo is licensed under the Apache License, Version 2.0; its `LICENSE` file is reproduced unchanged
in [`LICENSE`](LICENSE). Paseo ships no `NOTICE` file at this commit.

## Changes

The files in this directory are not modified. Before importing them, the test helper checks each
file's SHA-256 against the table above (and fails on a mismatch), then writes a copy to
`skills/.paseo-host/` (ignored by git) with only the app's `@/` import alias rewritten to relative
paths:

| Original import | Rewritten to | In |
| --- | --- | --- |
| `"@/assistant-file-links"` | `"../../assistant-file-links/parse"` | `source.ts` |
| `"@/assistant-file-links/extensions"` | `"../../assistant-file-links/extensions"` | `source.ts` |
| `"@/utils/path"` | `"../utils/path"` | `parse.ts` |

`@/assistant-file-links` normally resolves to that folder's `index.ts`, which also pulls in React;
`parse.ts` is the module that defines what `source.ts` imports from it.

Raising the plugin's `requirements.paseo` means replacing these files with the new release's,
updating the hashes here and in `../paseo-markdown.ts`.
