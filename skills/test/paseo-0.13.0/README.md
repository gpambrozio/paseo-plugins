# Paseo 0.13.0 Markdown preparation (test fixture)

These five files are copied unchanged from [getpaseo/paseo](https://github.com/getpaseo/paseo) at
commit `d34d17a9072149320ace35ec2a2e5c7dcd992cb3`, the commit the `v0.13.0` tag points at, from
`packages/app/src/`:

| File | SHA-256 |
| --- | --- |
| `src/components/markdown/source.ts` | `2560735bf882cbaaaca16b093a30b23a05614ceccf47ab04c615fcb272954f83` |
| `src/components/markdown/html.ts` | `acd338bddb5fad4ab7ea926049ad479cc2514e29bc5a4a3453aab07c9c0d9106` |
| `src/assistant-file-links/parse.ts` | `76030cad24a3a27f35d52e02ebf8fe79ee71ddd5957dcf0825b0928841d4c2da` |
| `src/assistant-file-links/extensions.ts` | `7788cc8240b69d350d45604cee7ec63dcbd39f2877918cf89b07be088fea6693` |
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
