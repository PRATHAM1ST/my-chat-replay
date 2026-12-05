import { useEffect, useState } from "react";
import { Download, Package, UserRound } from "lucide-react";
import type { WaClient } from "@/lib/whatsapp/client";
import { parseVCard, type VCard } from "@/lib/whatsapp/vcard";
import { useMediaUrl } from "./useMediaUrl";

interface Props {
  file: string;
  client: WaClient;
}

const baseName = (file: string) => file.split("/").pop() ?? file;

function FileFallback({ file, client, note }: Props & { note: string }) {
  const { url } = useMediaUrl(file, client);
  const label = baseName(file);
  return (
    <a
      href={url ?? undefined}
      download={label}
      className="flex w-[280px] max-w-full items-center gap-3 rounded-[6px] bg-black/[0.045] px-3 py-2.5 hover:bg-black/[0.07] dark:bg-white/[0.06] dark:hover:bg-white/[0.1]"
    >
      <Package className="size-5 shrink-0 text-wa-meta" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13.5px]" title={label}>
          {label}
        </span>
        <span className="mt-0.5 block text-[11px] text-wa-meta">{note}</span>
      </span>
      <Download className="size-4 shrink-0 text-wa-meta" />
    </a>
  );
}

/** A shared WhatsApp sticker pack: preview grid, expandable to every sticker. */
export function StickerPack({ file, client }: Props) {
  const [urls, setUrls] = useState<string[] | null>(null);
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    let made: string[] = [];
    client
      .pack(file)
      .then((stickers) => {
        made = stickers.map((s) => URL.createObjectURL(s.blob));
        if (!alive) return made.forEach((u) => URL.revokeObjectURL(u));
        setUrls(made);
      })
      .catch(() => alive && setError(true));
    return () => {
      alive = false;
      made.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [client, file]);

  if (error) return <FileFallback file={file} client={client} note="Sticker pack" />;

  const shown = open ? (urls ?? []) : (urls ?? []).slice(0, 4);
  return (
    <div className="w-[260px] max-w-full rounded-[8px] bg-black/[0.04] p-2 dark:bg-white/[0.06]">
      <div className="grid grid-cols-4 gap-1.5">
        {urls
          ? shown.map((u, i) => (
              <img key={u} src={u} alt={`Sticker ${i + 1}`} className="aspect-square w-full object-contain" />
            ))
          : Array.from({ length: 4 }, (_, i) => (
              <span key={i} className="wa-media-skeleton block aspect-square rounded-md" />
            ))}
      </div>
      <div className="mt-2 flex items-center justify-between gap-2 px-1">
        <span className="min-w-0">
          <span className="block text-[13.5px] font-medium">Sticker pack</span>
          <span className="block text-[11.5px] text-wa-meta">
            {urls ? `${urls.length} sticker${urls.length === 1 ? "" : "s"}` : "Opening…"}
          </span>
        </span>
        {urls && urls.length > 4 && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="shrink-0 rounded-full px-3 py-1 text-[13px] font-medium text-wa-teal hover:bg-black/5 dark:text-wa-green dark:hover:bg-white/10"
          >
            {open ? "Show less" : "View all"}
          </button>
        )}
      </div>
    </div>
  );
}

/** A shared contact (.vcf), shown like WhatsApp's contact card. */
export function ContactCard({ file, client }: Props) {
  const { url } = useMediaUrl(file, client);
  const [card, setCard] = useState<VCard | null>(null);

  useEffect(() => {
    if (!url) return;
    let alive = true;
    fetch(url)
      .then((r) => r.text())
      .then((t) => alive && setCard(parseVCard(t)))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [url]);

  const name = card?.name || baseName(file).replace(/\.vcf$/i, "");
  return (
    <div className="w-[260px] max-w-full overflow-hidden rounded-[8px] bg-black/[0.04] dark:bg-white/[0.06]">
      <div className="flex items-center gap-3 px-3 py-2.5">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-wa-meta/30 text-white">
          <UserRound className="size-6" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-[14.5px] font-medium">{name}</span>
          {card?.phones.map((p) => (
            <a key={p} href={`tel:${p.replace(/[^\d+]/g, "")}`} className="block truncate text-[12.5px] text-wa-meta hover:underline">
              {p}
            </a>
          ))}
        </span>
      </div>
      <a
        href={url ?? undefined}
        download={baseName(file)}
        className="block border-t border-black/10 py-2 text-center text-[13.5px] font-medium text-wa-teal hover:bg-black/5 dark:border-white/10 dark:text-wa-green dark:hover:bg-white/5"
      >
        Save contact
      </a>
    </div>
  );
}
