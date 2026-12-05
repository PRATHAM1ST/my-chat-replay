export interface VCard {
  name: string;
  phones: string[];
}

export function parseVCard(text: string): VCard {
  // unfold continuation lines (RFC 6350 §3.2)
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  let name = "";
  const phones: string[] = [];
  for (const line of lines) {
    const at = line.indexOf(":");
    if (at < 0) continue;
    const key = line.slice(0, at).toUpperCase();
    const value = line.slice(at + 1).trim();
    if (key === "FN" || key.startsWith("FN;")) name = value;
    else if (!name && (key === "N" || key.startsWith("N;")))
      name = value.split(";").filter(Boolean).reverse().join(" ");
    else if (key === "TEL" || key.startsWith("TEL;") || /\.TEL(;|$)/.test(key)) phones.push(value);
  }
  return { name, phones };
}

