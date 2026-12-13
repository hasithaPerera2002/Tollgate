// Mini local agent harness: talks to Ollama, runs a tool loop.
// Run: npx tsx harness.ts
import { readFile, writeFile } from "node:fs/promises";
import { execSync } from "node:child_process";
import * as path from "node:path";
import * as readline from "readline/promises";

const MODEL = process.env.MODEL ?? "qwen2.5:3b";
const HOST = process.env.OLLAMA_URL ?? "http://localhost:11434";
const MAX_STEPS = 8;
const WORKDIR = process.cwd();

type Msg = {
    role: "system" | "user" | "assistant" | "tool";
    content: string;
    tool_calls?: { function: { name: string; arguments: Record<string, string> } }[];
    tool_name?: string;
};

// ---- Tool definitions the model can see ----
const toolDefs = [
    {
        type: "function",
        function: {
            name: "read_file",
            description: "Read a text file inside the working folder",
            parameters: {
                type: "object",
                properties: { path: { type: "string", description: "Relative file path" } },
                required: ["path"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "write_file",
            description: "Create or overwrite a text file inside the working folder",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Relative file path" },
                    content: { type: "string", description: "Full file content" },
                },
                required: ["path", "content"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "run_command",
            description: "Run a shell command in the working folder (user must approve)",
            parameters: {
                type: "object",
                properties: { command: { type: "string", description: "Shell command" } },
                required: ["command"],
            },
        },
    },
];

// ---- Safety: keep file access inside the working folder ----
function safePath(p: string): string {
    const full = path.resolve(WORKDIR, p);
    if (!full.startsWith(WORKDIR + path.sep) && full !== WORKDIR) {
        throw new Error("Path is outside the working folder");
    }
    return full;
}

// ---- Tool implementations ----
async function runTool(
    name: string,
    args: Record<string, string>,
    rl: readline.Interface
): Promise<string> {
    try {
        if (name === "read_file") {
            return await readFile(safePath(args.path), "utf8");
        }
        if (name === "write_file") {
            await writeFile(safePath(args.path), args.content, "utf8");
            return `Wrote ${args.content.length} characters to ${args.path}`;
        }
        if (name === "run_command") {
            const ok = await rl.question(`\n[approve command?] ${args.command}  (y/N) `);
            if (ok.trim().toLowerCase() !== "y") return "User denied the command.";
            const out = execSync(args.command, { cwd: WORKDIR, timeout: 30_000, encoding: "utf8" });
            return out.slice(0, 4000) || "(no output)";
        }
        return `Unknown tool: ${name}`;
    } catch (err) {
        // Return errors to the model so it can recover
        return `Error: ${(err as Error).message}`;
    }
}

// ---- One call to Ollama ----
async function chat(messages: Msg[]): Promise<Msg> {
    const res = await fetch(`${HOST}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: MODEL, messages, tools: toolDefs, stream: false }),
    });
    if (!res.ok) throw new Error(`Ollama error ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as { message: Msg };
    return data.message;
}

// ---- The agent loop: think, call tools, read results, repeat ----
async function main() {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const messages: Msg[] = [
        {
            role: "system",
            content:
                "You are a helpful coding assistant. Use the tools to read and write files " +
                "in the working folder. Think step by step and keep answers short.",
        },
    ];
    console.log(`Harness ready. Model: ${MODEL}. Type 'exit' to quit.`);

    while (true) {
        const input = await rl.question("\nyou> ");
        if (input.trim() === "exit") break;
        messages.push({ role: "user", content: input });

        for (let step = 0; step < MAX_STEPS; step++) {
            const reply = await chat(messages);
            messages.push(reply);

            if (!reply.tool_calls?.length) {
                console.log(`\nagent> ${reply.content}`);
                break;
            }
            for (const call of reply.tool_calls) {
                const { name, arguments: args } = call.function;
                console.log(`\n[tool] ${name}(${JSON.stringify(args)})`);
                const result = await runTool(name, args, rl);
                messages.push({ role: "tool", tool_name: name, content: result });
            }
            if (step === MAX_STEPS - 1) console.log("\n[stopped: max steps reached]");
        }
    }
    rl.close();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});