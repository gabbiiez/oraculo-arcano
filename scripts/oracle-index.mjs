// Pure projection for private maintenance. Never commit inputs or output.
export const fields = {
  Character: "character_name history",
  Companion: "name specialization technique description",
  ImmersionEntry: "title section category situation meaning",
  Creature: "name description abilities habitat",
  Technique: "name description effect element learning_state energy_cost",
  CampaignSession: "number title summary events",
  NPC: "name description",
  Location: "name description",
};
export function project(db) {
  const out = [],
    seen = new Set();
  function add(id, text, members = "") {
    if (seen.has(id) || id.length > 64) throw Error("Invalid vector identifier");
    seen.add(id);
    let a = 2166136261,
      b = 5381;
    for (const ch of text + "|" + members) {
      a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
      b = Math.imul(b, 33) ^ ch.charCodeAt(0);
    }
    out.push({
      id,
      text,
      metadata: {
        rev: (a >>> 0).toString(16) + "-" + (b >>> 0).toString(16),
        ...(members ? { members } : {}),
      },
    });
  }
  for (const n of Object.keys(fields)) {
    const rows = db[n];
    if (
      !rows?.length ||
      rows.some((r) => !/^[a-f0-9]{24}$/.test(r.id)) ||
      new Set(rows.map((r) => r.id)).size !== rows.length
    )
      throw Error("Partial or duplicate input " + n);
    if (n === "ImmersionEntry") {
      for (const section of new Set(rows.map((r) => r.section))) {
        if (!/^[a-z_-]{1,24}$/.test(section)) throw Error("Invalid section");
        const group = rows
          .filter((r) => r.section === section)
          .sort((a, b) => a.id.localeCompare(b.id));
        for (let i = 0; i < group.length; i += 20) {
          const pack = group.slice(i, i + 20);
          add(
            "Guide:" + section + ":" + i / 20,
            section +
              " " +
              pack
                .map((r) =>
                  [r.category, r.title, r.situation || r.meaning]
                    .filter(Boolean)
                    .join(" ")
                    .slice(0, 95),
                )
                .join(" | "),
            pack.map((r) => r.id).join(","),
          );
        }
      }
      continue;
    }
    for (const r of rows) {
      const title = r.name || r.title || r.character_name;
      const body =
        n === "CampaignSession"
          ? r.events
          : n === "Character"
            ? r.history
            : [
                r.description,
                r.effect,
                r.abilities,
                r.element,
                r.habitat,
                r.specialization,
                r.technique,
              ]
                .filter(Boolean)
                .join(" ")
                .slice(0, 1200);
      const parts = n === "CampaignSession" ? [r.summary || ""] : [];
      let buf = "";
      for (const line of (body || "").split("\n")) {
        if (buf && buf.length + line.length > 950) {
          parts.push(buf);
          buf = "";
        }
        buf += (buf ? " " : "") + line;
        while (buf.length > 1300) {
          parts.push(buf.slice(0, 1200));
          buf = buf.slice(1200);
        }
      }
      if (buf || !parts.length) parts.push(buf);
      parts.forEach((s, i) => add(n + ":" + r.id + ":" + i, title + " — " + s));
    }
  }
  return out;
}
