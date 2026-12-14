import { handleBridgeChat } from "../src/bridge-chat.ts";
import assert from "node:assert/strict";
const key = "x".repeat(40),
  id = "a".repeat(24);
let generated = 0,
  last,
  fail = false;
const env = {
  ORACULO_SHARED_SECRET: key,
  AI: {
    async run(model, p) {
      if (model.includes("bge")) return { data: [Array(1024).fill(0.1)] };
      generated++;
      last = p.messages;
      await new Promise((r) => setTimeout(r, 20));
      if (fail) throw Object.assign(new Error("temporary"), { statusCode: 503 });
      return { choices: [{ message: { content: "18 HP e 32 MP" }, finish_reason: "stop" }] };
    },
  },
  GRIMORIO_VECTORIZE: {
    async query() {
      return {
        matches: [
          { id: "Companion:" + id + ":0", score: 0.58 },
          { id: "AppConfig:" + id + ":0", score: 0.9 },
        ],
      };
    },
  },
};
const history = Array.from({ length: 16 }, (_, i) =>
  i % 2
    ? { role: "oracle", content: "INVENCAO" }
    : { role: "user", content: "Teste " + i + "?".repeat(1500) },
);
const records = [
  { entity: "Companion", id, data: { name: "Sméagol", secrets: "PRIVADO" } },
  { entity: "AppConfig", data: { value: "PRIVADO" } },
  { entity: "PreparationItem", data: { text: "PLANO" } },
  ...Array.from({ length: 95 }, (_, i) => ({
    entity: "Stat",
    data: { name: "extra" + i, text: "a".repeat(450) },
  })),
  {
    entity: "Technique",
    id,
    data: { name: "Relâmpago Direcionado", learning_state: "Desbloqueada", energy_cost: "2 PE" },
  },
  { entity: "CampaignSession", data: { number: 6, events: "a".repeat(5400) + "FIMCONFIRMADO" } },
];
function call(body = {}, secret = key) {
  return handleBridgeChat(
    new Request("https://example.org/api/bridge/chat", {
      method: "POST",
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "Imersão",
        prompt: "Sméagol e Relâmpago Direcionado na última sessão?",
        history,
        context: { records },
        ...body,
      }),
    }),
    env,
  );
}
assert.equal((await call({}, "errado")).status, 401);
assert.equal((await call({ mode: "invalid" })).status, 400);
assert.equal((await call({ prompt: "a".repeat(4001) })).status, 400);
const pair = await Promise.all([call(), call()]);
assert.equal(generated, 1);
for (const r of pair) {
  let data = await r.json();
  assert.equal(data.answer, "18 PV e 32 PE");
  assert.match(data.search, /1 correspond/);
}
assert.equal(last.length, 2);
assert.doesNotMatch(last[1].content, /INVENCAO|PLANO|PRIVADO|Teste 0/);
for (const mode of ["Imersão", "Estratégico"]) {
  await call({ mode });
  assert.match(last[1].content, /Desbloqueada/);
  assert.match(last[1].content, /FIMCONFIRMADO/);
  assert.match(last[0].content, /falha crítica foi da criatura/);
  assert.match(last[0].content, /transporte de terceiros/);
  assert.match(last[0].content, /Ausência de aura não prova/);
  assert.ok(last[1].content.length < 31000);
}
assert.equal(
  (await (await call({ operation: "search", prompt: "Sméagol" })).json()).hits.length,
  1,
);
delete env.GRIMORIO_VECTORIZE;
assert.equal((await call()).status, 200);
fail = true;
assert.equal((await call()).status, 503);
fail = false;
assert.equal((await call()).status, 200);
console.log("Regression OK");

const required = [
  "Character",
  "ImmersionEntry",
  "InventoryItem",
  "Technique",
  "Companion",
  "CampaignSession",
];
for (const budget of [34700, 48000]) {
  const batch = Array.from({ length: 90 }, (_, i) => ({
    entity: required[i - 84] ?? "Stat",
    id: String(i),
    label: "Fonte " + i,
    data: { tag: "marcador-" + i + "!", text: "ação ".repeat(36) },
  }));
  Object.assign(batch[84].data, { history: "Sandman ".repeat(900) + "HISTORIA_INTEIRA" });
  Object.assign(batch[86].data, { name: "Poção de teste", quantity: 3 });
  Object.assign(batch[87].data, { name: "Relâmpago Direcionado", learning_state: "Desbloqueada" });
  Object.assign(batch[89].data, { events: "INICIO_CRONICA" + "c".repeat(2200) + "FIM_CRONICA" });
  const size = () => batch.reduce((n, r) => n + JSON.stringify(r).length, 0);
  batch[0].data.text += "x".repeat(budget - size());
  assert.equal(size(), budget);
  const sources = required.map((entity) => ({ entity, matched_by: "obrigatória" }));
  for (const mode of ["Imersão", "Estratégico"]) {
    const result = await call({
      mode,
      history: [],
      prompt: "Como recuperar PV e PE?",
      context: { records: batch, sources },
    });
    assert.equal(result.status, 200);
    const [system, user] = last.map((m) => m.content);
    for (const item of batch) assert.ok(user.includes(JSON.stringify(item.data)), item.data.tag);
    for (const marker of [
      "aura distorcida",
      "imobilização",
      "quantidade real",
      "Não confundas quantidade",
      "Sméagol é inteligente",
      "transporte de terceiros",
    ])
      assert.ok(system.includes(marker), marker);
    console.log("Contexto intacto", mode, budget, batch.length);
  }
}
