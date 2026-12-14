// Manutenção privada fora da rota de chat. Não persista snapshots no GitHub.
// Recebe páginas completas já autorizadas e um adaptador Vectorize do operador.
const entities = ["Creature", "CampaignSession", "NPC", "Location", "Technique"];
const chunks = (n,r)=>{let parts=n==='CampaignSession'?[r.summary,...(r.events||'').split('\n').reduce((a,l)=>{if(!a.length||a.at(-1).length+l.length>950)a.push(l);else a[a.length-1]+=' '+l;return a},[])]:[[r.description,r.effect,r.abilities,r.element,r.habitat].filter(Boolean).join(' ').slice(0,1200)];return parts.map((p,i)=>({id:n+':'+r.id+':'+i,text:(r.name||r.title)+' — '+p}))};

export function snapshot(data) {
  const rows = new Map();
  for (const name of entities) {
    if (!Array.isArray(data[name]) || !data[name].length) throw Error("Incomplete collection");
    for (const record of data[name]) {
      if (!/^[a-f0-9]{24}$/.test(record.id)) throw Error("Missing id");
      for (const row of chunks(name, record)) {
        if (rows.has(row.id)) throw Error("Duplicate id");
        rows.set(row.id,row.text);
      }
    }
  }
  return rows;
}

// previous = última leitura confirmada. live = IDs listados, com paginação completa.
// Nunca apaga IDs sem vínculo com o snapshot anterior. Reaplicar é idempotente.
export async function reconcile(previous, current, live, io, complete = false) {
  const changed = [...current].filter(([id,text])=>!live.has(id) || previous.get(id)!==text);
  const obsolete = [...previous.keys()].filter(id=>live.has(id) && !current.has(id));
  if (obsolete.length && !complete) throw Error("Confirm full snapshot before removal");
  for (let start=0; start<changed.length; start+=15) {
    const batch = changed.slice(start,start+15);
    const vectors = await io.embed(batch.map(([,text])=>text));
    if (vectors.length!==batch.length || vectors.some(v=>v.length!==1024 || !v.every(Number.isFinite))) throw Error("Invalid embedding");
    const mutation = await io.upsert(batch.map(([id],i)=>({id,values:vectors[i]})));
    await io.verify(mutation,batch.map(([id])=>id),true);
  }
  for (let start=0;start<obsolete.length;start+=100) {
    const ids=obsolete.slice(start,start+100);
    await io.verify(await io.deleteByIds(ids),ids,false);
  }
  return {upserted:changed.length,deleted:obsolete.length};
}

// Executar em manutenção confiável, sem expor rota pública nem credenciais.
// A verificação compara valores, pois o ID pode já existir antes do upsert.
export function adapter(env, pause = ms => new Promise(resolve=>setTimeout(resolve,ms))) {
  const index = env.GRIMORIO_VECTORIZE;
  return {
    embed: async text => (await env.AI.run("@cf/baai/bge-m3",{text})).data,
    upsert: async rows => ({receipt:await index.upsert(rows), rows}),
    deleteByIds: async ids => ({receipt:await index.deleteByIds(ids)}),
    async verify({receipt,rows},ids,present) {
      if (!receipt?.mutationId) throw Error("Mutation not acknowledged");
      for (const ms of [1000,3000,6000,12000,24000,48000,60000]) {
        await pause(ms);
        const results = await index.getByIds(ids);
        if (!present && results.length===0) return;
        if (present && rows.every(row=>{
          const v=results.find(e=>e.id===row.id)?.values;
          return v?.length===1024 && row.values.every((x,i)=>Math.abs(x-v[i])<0.00001);
        })) return;
      }
      throw Error("Unconfirmed mutation; retain previous snapshot and retry");
    }
  };
}
