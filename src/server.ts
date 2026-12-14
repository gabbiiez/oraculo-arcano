import { handleBridgeChat } from "./bridge-chat";
import { createWorkersAI } from "workers-ai-provider";
import { callable, routeAgentRequest, type Schedule } from "agents";
import { getSchedulePrompt, scheduleSchema } from "agents/schedule";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  pruneMessages,
  stepCountIs,
  streamText,
  tool
} from "ai";
import { z } from "zod";

export class ChatAgent extends AIChatAgent<Env> {
  maxPersistedMessages = 100;
  chatRecovery = true;
  // Wait for MCP connections to be re-established after hibernation before
  // processing a message, so MCP tools aren't intermittently missing.
  waitForMcpConnections = true;

  onStart() {
    // Configure OAuth popup behavior for MCP servers that require authentication
    this.mcp.configureOAuthCallback({
      customHandler: (result) => {
        if (result.authSuccess) {
          return new Response("<script>window.close();</script>", {
            headers: { "content-type": "text/html" },
            status: 200
          });
        }
        return new Response(
          `Authentication Failed: ${result.authError || "Unknown error"}`,
          { headers: { "content-type": "text/plain" }, status: 400 }
        );
      }
    });
  }

  @callable()
  async addServer(name: string, url: string) {
    return await this.addMcpServer(name, url);
  }

  @callable()
  async removeServer(serverId: string) {
    await this.removeMcpServer(serverId);
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const mcpTools = this.mcp.getAITools();
    const workersai = createWorkersAI({ binding: this.env.AI });

    const result = streamText({
      model: workersai("@cf/google/gemma-4-26b-a4b-it", {
        sessionAffinity: this.sessionAffinity
      }),
      system: `You are a helpful assistant that can understand images. You can check the weather, get the user's timezone, run calculations, and schedule tasks. When users share images, describe what you see and answer questions about them.

${getSchedulePrompt({ date: new Date() })}

If the user asks to schedule a task, use the schedule tool to schedule the task.`,
      // Prune old tool calls and reasoning to save tokens on long conversations
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages),
        toolCalls: "before-last-2-messages",
        reasoning: "before-last-message"
      }),
      tools: {
        // MCP tools from connected servers
        ...mcpTools,

        // Server-side tool: runs automatically on the server
        getWeather: tool({
          description: "Get the current weather for a city",
          inputSchema: z.object({
            city: z.string().describe("City name")
          }),
          execute: async ({ city }) => {
            // Replace with a real weather API in production
            const conditions = ["sunny", "cloudy", "rainy", "snowy"];
            const temp = Math.floor(Math.random() * 30) + 5;
            return {
              city,
              temperature: temp,
              condition:
                conditions[Math.floor(Math.random() * conditions.length)],
              unit: "celsius"
            };
          }
        }),

        // Client-side tool: no execute function — the browser handles it
        getUserTimezone: tool({
          description:
            "Get the user's timezone from their browser. Use this when you need to know the user's local time.",
          inputSchema: z.object({})
        }),

        // Approval tool: requires user confirmation before executing
        calculate: tool({
          description:
            "Perform a math calculation with two numbers. Requires user approval for large numbers.",
          inputSchema: z.object({
            a: z.number().describe("First number"),
            b: z.number().describe("Second number"),
            operator: z
              .enum(["+", "-", "*", "/", "%"])
              .describe("Arithmetic operator")
          }),
          needsApproval: async ({ a, b }) =>
            Math.abs(a) > 1000 || Math.abs(b) > 1000,
          execute: async ({ a, b, operator }) => {
            const ops: Record<string, (x: number, y: number) => number> = {
              "+": (x, y) => x + y,
              "-": (x, y) => x - y,
              "*": (x, y) => x * y,
              "/": (x, y) => x / y,
              "%": (x, y) => x % y
            };
            if (operator === "/" && b === 0) {
              return { error: "Division by zero" };
            }
            return {
              expression: `${a} ${operator} ${b}`,
              result: ops[operator](a, b)
            };
          }
        }),

        scheduleTask: tool({
          description:
            "Schedule a task to be executed at a later time. Use this when the user asks to be reminded or wants something done later.",
          inputSchema: scheduleSchema,
          execute: async ({ when, description }) => {
            if (when.type === "no-schedule") {
              return "Not a valid schedule input";
            }
            const input =
              when.type === "scheduled"
                ? when.date
                : when.type === "delayed"
                  ? when.delayInSeconds
                  : when.type === "cron"
                    ? when.cron
                    : null;
            if (!input) return "Invalid schedule type";
            try {
              this.schedule(input, "executeTask", description, {
                idempotent: true
              });
              return `Task scheduled: "${description}" (${when.type}: ${input})`;
            } catch (error) {
              return `Error scheduling task: ${error}`;
            }
          }
        }),

        getScheduledTasks: tool({
          description: "List all tasks that have been scheduled",
          inputSchema: z.object({}),
          execute: async () => {
            const tasks = this.getSchedules();
            return tasks.length > 0 ? tasks : "No scheduled tasks found.";
          }
        }),

        cancelScheduledTask: tool({
          description: "Cancel a scheduled task by its ID",
          inputSchema: z.object({
            taskId: z.string().describe("The ID of the task to cancel")
          }),
          execute: async ({ taskId }) => {
            try {
              this.cancelSchedule(taskId);
              return `Task ${taskId} cancelled.`;
            } catch (error) {
              return `Error cancelling task: ${error}`;
            }
          }
        })
      },
      stopWhen: stepCountIs(20),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }

  async executeTask(description: string, _task: Schedule<string>) {
    // Do the actual work here (send email, call API, etc.)
    console.log(`Executing scheduled task: ${description}`);

    // Notify connected clients via a broadcast event.
    // We use broadcast() instead of saveMessages() to avoid injecting
    // into chat history — that would cause the AI to see the notification
    // as new context and potentially loop.
    this.broadcast(
      JSON.stringify({
        type: "scheduled-task",
        description,
        timestamp: new Date().toISOString()
      })
    );
  }
}

const GITHUB_STATE_COOKIE = "gh_oauth_state";
const GITHUB_TOKEN_COOKIE = "gh_access_token";
const GITHUB_SCOPE = "read:user";
const GITHUB_API_VERSION = "2022-11-28";

export type GitHubUser = {
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string;
};

type CookieOptions = {
  httpOnly?: boolean;
  maxAge?: number;
  path?: string;
  sameSite?: "Lax" | "Strict" | "None";
  secure?: boolean;
};

function getGitHubConfig(env: Env & { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string }) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    throw new Error(
      "Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET in .env before starting the example."
    );
  }

  return {
    clientId: env.GITHUB_CLIENT_ID,
    clientSecret: env.GITHUB_CLIENT_SECRET
  };
}

function shouldUseSecureCookies(request: Request) {
  return new URL(request.url).protocol === "https:";
}

function buildCookie(name: string, value: string, options: CookieOptions = {}) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path ?? "/"}`,
    `SameSite=${options.sameSite ?? "Lax"}`
  ];

  if (options.httpOnly ?? true) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  if (typeof options.maxAge === "number") {
    parts.push(`Max-Age=${options.maxAge}`);
  }

  return parts.join("; ");
}

function clearCookie(name: string, request: Request) {
  return buildCookie(name, "", {
    httpOnly: true,
    maxAge: 0,
    secure: shouldUseSecureCookies(request)
  });
}

function getCookie(request: Request, name: string) {
  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return null;

  for (const cookie of cookieHeader.split(";")) {
    const [rawName, ...rest] = cookie.trim().split("=");
    if (rawName !== name) continue;
    return decodeURIComponent(rest.join("="));
  }

  return null;
}

function createNoStoreHeaders(headers?: HeadersInit) {
  const result = new Headers(headers);
  result.set("Cache-Control", "no-store");
  return result;
}

function getRedirectUri(request: Request) {
  const url = new URL(request.url);
  return `${url.origin}/auth/callback`;
}

function getAuthorizeUrl(request: Request, env: Env & { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string }, state: string) {
  const { clientId } = getGitHubConfig(env);
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", getRedirectUri(request));
  url.searchParams.set("scope", GITHUB_SCOPE);
  url.searchParams.set("state", state);
  return url.toString();
}

function createGitHubHeaders(token?: string) {
  const headers = new Headers({
    Accept: "application/vnd.github+json",
    "User-Agent": "cloudflare-auth-agent",
    "X-GitHub-Api-Version": GITHUB_API_VERSION
  });

  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  return headers;
}

async function exchangeCodeForToken(request: Request, env: Env & { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string }, code: string) {
  const { clientId, clientSecret } = getGitHubConfig(env);
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "cloudflare-auth-agent"
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: getRedirectUri(request)
    })
  });

  const payload = (await response.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || !payload.access_token) {
    
    throw new Error(["incorrect_client_credentials","redirect_uri_mismatch","bad_verification_code","unverified_user_email","unsupported_grant_type","invalid_grant"].includes(payload.error ?? "") ? payload.error : "token_exchange_http_" + response.status);
  }

  return payload.access_token;
}

async function fetchGitHubUser(token: string): Promise<GitHubUser | null> {
  const response = await fetch("https://api.github.com/user", {
    headers: createGitHubHeaders(token)
  });

  if (response.status === 401) {
    return null;
  }

  if (!response.ok) {
    throw new Error(`GitHub user lookup failed (${response.status})`);
  }

  const payload = (await response.json()) as {
    id?: number;
    login?: string;
    name?: string | null;
    avatar_url?: string;
  };

  if (
    typeof payload.id !== "number" ||
    typeof payload.login !== "string" ||
    typeof payload.avatar_url !== "string"
  ) {
    throw new Error("GitHub user response was missing required fields");
  }

  return {
    id: payload.id,
    login: payload.login,
    name: payload.name ?? null,
    avatarUrl: payload.avatar_url
  };
}

export function createUnauthorizedResponse(request: Request) {
  const headers = createNoStoreHeaders();
  headers.append("Set-Cookie", clearCookie(GITHUB_TOKEN_COOKIE, request));
  return new Response("Unauthorized", { status: 401, headers });
}

export async function getGitHubUserFromRequest(
  request: Request
): Promise<GitHubUser | null> {
  const token = getCookie(request, GITHUB_TOKEN_COOKIE);
  if (!token) return null;
  const user = await fetchGitHubUser(token);
  return user?.id === 367860926 ? user : null;
}

export function handleGitHubLogin(request: Request, env: Env & { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string }) {
  const state = crypto.randomUUID();
  const headers = createNoStoreHeaders({
    Location: getAuthorizeUrl(request, env, state)
  });

  headers.append(
    "Set-Cookie",
    buildCookie(GITHUB_STATE_COOKIE, state, {
      httpOnly: true,
      maxAge: 600,
      secure: shouldUseSecureCookies(request)
    })
  );

  return new Response(null, { status: 302, headers });
}

export async function handleGitHubCallback(request: Request, env: Env & { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string }) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  const expectedState = getCookie(request, GITHUB_STATE_COOKIE);
  const oauthError = url.searchParams.get("error");

  const headers = createNoStoreHeaders();
  headers.append("Set-Cookie", clearCookie(GITHUB_STATE_COOKIE, request));

  if (oauthError) {
    return new Response(`GitHub OAuth failed: ${oauthError}`, {
      status: 400,
      headers
    });
  }

  if (!code || !returnedState || returnedState !== expectedState) {
    return new Response("Invalid GitHub OAuth callback", {
      status: 400,
      headers
    });
  }

  let token: string;
  try { token = await exchangeCodeForToken(request, env, code); } catch (error) { const code = error instanceof Error ? error.message : ""; const safe = /^(incorrect_client_credentials|redirect_uri_mismatch|bad_verification_code|unverified_user_email|unsupported_grant_type|invalid_grant|token_exchange_http_[0-9]{3})$/.test(code) ? code : "network_or_response_error"; return new Response("GitHub OAuth: " + safe, {status:502,headers}); }
  const user = await fetchGitHubUser(token);

  if (!user || user.id !== 367860926) {
    return new Response("Acesso não autorizado", {
      status: 401,
      headers
    });
  }

  headers.set("Location", "/");
  headers.append(
    "Set-Cookie",
    buildCookie(GITHUB_TOKEN_COOKIE, token, {
      httpOnly: true,
      secure: shouldUseSecureCookies(request)
    })
  );

  return new Response(null, { status: 302, headers });
}

export function handleLogout(request: Request) {
  const headers = createNoStoreHeaders();
  headers.append("Set-Cookie", clearCookie(GITHUB_STATE_COOKIE, request));
  headers.append("Set-Cookie", clearCookie(GITHUB_TOKEN_COOKIE, request));
  return new Response(null, { status: 204, headers });
}

export default {
 async fetch(request: Request, env: Env & { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string }) {
  const url = new URL(request.url);
  const origin = "https://oraculo-arcano.milkyjaetae.workers.dev";
  if (url.origin !== origin) return new Response("Forbidden", {status:403});
  try {
   if (url.pathname === "/api/bridge/check" && request.method === "POST") {
    const secret = (env as Env & {ORACULO_SHARED_SECRET?: string}).ORACULO_SHARED_SECRET;
    if (!secret || secret.length < 32) return new Response("Unavailable",{status:503});
    const supplied = request.headers.get("Authorization") || "";
    const enc = new TextEncoder();
    const a = new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(supplied)));
    const b = new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode("Bearer "+secret)));
    let diff=0; for(let i=0;i<a.length;i++) diff |= a[i]^b[i];
    return Response.json({connected:diff===0},{status:diff===0?200:401,headers:{"Cache-Control":"no-store"}});
   }
   if (url.pathname === "/api/bridge/chat" && request.method === "POST") return await handleBridgeChat(request, env);
   if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return new Response("Unavailable",{status:503});
   if (url.pathname === "/auth/login" && request.method === "GET") return handleGitHubLogin(request, env);
   if (url.pathname === "/auth/callback" && request.method === "GET") return await handleGitHubCallback(request, env);
   const user = await getGitHubUserFromRequest(request);
   if (!user) return createUnauthorizedResponse(request);
   if ((request.method !== "GET" || request.headers.get("Upgrade")) && request.headers.get("Origin") !== origin) return new Response("Forbidden", {status:403});
   if (url.pathname === "/auth/logout" && request.method === "POST") return handleLogout(request);
   if (url.pathname === "/auth/me") return Response.json(user, {headers:{"Cache-Control":"no-store"}});
   if (url.pathname === "/" && request.method === "GET") return new Response("<!doctype html><html lang=\"pt-BR\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Oráculo Arcano</title><style>@import url(https://fonts.googleapis.com/css2?family=Caveat+Brush&family=Princess+Sofia&display=swap); *{box-sizing:border-box}body{margin:0;background:#101e18;color:#eadcba;font:18px 'Caveat Brush','Princess Sofia',cursive}main{max-width:850px;margin:auto;padding:24px;min-height:100dvh;display:flex;flex-direction:column;gap:18px}header{border-bottom:1px solid #a58a50;padding-bottom:18px}h1{font-family:'Princess Sofia',Georgia,serif;color:#d5b66e;margin:0;font-size:30px}small{color:#c2b89f}#messages{flex:1;min-height:45vh;display:flex;flex-direction:column;gap:12px}.message{padding:16px;background:#20382a;border:1px solid #75643d;border-radius:12px;white-space:pre-wrap;overflow-wrap:anywhere}.mine{align-self:flex-end;background:#354534}form{display:flex;gap:8px}textarea,select,button{font:inherit;border:1px solid #a58a50;border-radius:8px;padding:12px;background:#172b21;color:#eadcba}textarea{flex:1;min-width:0;resize:vertical}button{cursor:pointer;background:#d5b66e;color:#172b21}button:disabled{opacity:.5}nav{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}</style><main><header><h1>✧ Oráculo Arcano</h1><small>Grimório de Morgana Cinderwood · Mundo dos Sonhos</small></header><nav><select id=\"mode\" aria-label=\"Modo\"><option>Imersão</option><option>Estratégico</option></select><button id=\"logout\">Sair</button></nav><section id=\"messages\" aria-live=\"polite\"><div class=\"message\">Saudações, Morgana. A inteligência artificial está em teste. A consulta ao Grimório ainda não está conectada.</div></section><form id=\"chat\"><textarea id=\"prompt\" maxlength=\"2000\" required placeholder=\"Consulte o Oráculo...\" aria-label=\"Mensagem\"></textarea><button id=\"send\">Enviar</button></form><small>Modo de teste · IA sem acesso aos registros da campanha.</small></main><script>const q=id=>document.getElementById(id);function add(t,mine){const d=document.createElement('div');d.className='message'+(mine?' mine':'');d.textContent=t;q('messages').append(d);d.scrollIntoView({block:'nearest'});}q('logout').onclick=async()=>{await fetch('/auth/logout',{method:'POST'});location.href='/auth/login'};q('chat').onsubmit=async e=>{e.preventDefault();const p=q('prompt').value.trim();if(!p)return;add(p,true);q('prompt').value='';q('send').disabled=true;try{const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt:p,mode:q('mode').value})});const j=await r.json();add(j.answer||j.error||'Resposta indisponível.');}catch{add('Falha de conexão.');}finally{q('send').disabled=false;}};</script></html>", {headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"}});
   if (url.pathname === "/api/chat" && request.method === "POST") {
    if (!request.headers.get("Content-Type")?.startsWith("application/json")) return Response.json({error:"Formato inválido."},{status:415});
    const raw = await request.text();
    if (raw.length > 12000) return Response.json({error:"Mensagem muito longa."},{status:413});
    let input: {prompt?: unknown;mode?: unknown};
    try { input = JSON.parse(raw); } catch { return Response.json({error:"Mensagem inválida."},{status:400}); }
    if (!input || typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 2000) return Response.json({error:"Mensagem inválida."},{status:400});
    try {
      const provider = createWorkersAI({binding:env.AI});
      const result = await streamText({model:provider("@cf/google/gemma-4-26b-a4b-it"),
        messages: [{role:"system",content:"És a conselheira arcana de Morgana Cinderwood. Fala em português brasileiro de fantasia medieval, com elegância, sabedoria e clareza, usando tratamentos e expressões naturais ao universo mágico, sem arcaísmo excessivo. Esta é uma fase de teste sem acesso ao Grimório. Não afirme conhecer registros, habilidades, inventário ou eventos atuais. Não invente fatos da campanha. Diferencie hipóteses de fatos fornecidos pela jogadora. Modo selecionado: "+(input.mode === "Estratégico" ? "Estratégico: sugestões e hipóteses identificadas." : "Imersão: respeite o conhecimento da personagem.")},{role:"user",content:input.prompt}],
        maxOutputTokens:1024
      });
      const output = {response:await result.text};
      return Response.json({answer:typeof output.response === "string" && output.response.trim() ? output.response : "O modelo não retornou texto utilizável."},{headers:{"Cache-Control":"no-store"}});
    } catch { return Response.json({error:"IA indisponível ou limite de uso atingido. Nenhum provedor alternativo será utilizado."},{status:503,headers:{"Cache-Control":"no-store"}}); }
   }
   return new Response("Not found",{status:404});
  } catch (error) { const stage = url.pathname === "/auth/login" ? "inicio" : url.pathname === "/auth/callback" ? "callback" : "sessao"; const kind = error instanceof Error ? error.name : "Unknown"; console.error("OAuth failure", stage, kind); return new Response("Falha de autenticação: " + stage + " (" + kind + ")", {status:503,headers:{"Cache-Control":"no-store"}}); }
 }
} satisfies ExportedHandler<Env>;
