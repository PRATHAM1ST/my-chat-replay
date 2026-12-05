<!-- LOVABLE:BEGIN -->

> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

<!-- LOVABLE:END -->

## Architecture

- Keep WhatsApp transcript parsing and index construction in the worker, using packed typed columns and content-fingerprinted local indexes; render rows lazily and read media on demand so multi-GB exports do not require whole-file memory.
- Sticker packs (STK_PK-*.zip/.enc nested ZIPs) are opened in the worker on demand and contact .vcf files parsed client-side; bump PARSER_REVISION in index-cache.ts whenever parsing rules change so saved indexes rebuild.
- Attachments are extracted via the central-directory offset (stored = File.slice, deflated = native DecompressionStream) with a smallest-first worker queue; videos over 12 MB and documents load only when tapped, so thumbnails never wait behind huge files.
