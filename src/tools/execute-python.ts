/**
 * execute-python 工具 — Pi 扩展
 *
 * 在 Windows 环境下安全执行 Python 代码。
 * 根除引号地狱和编码地狱两个核心痛点。
 *
 * 设计依据：D:\桌面\Python执行方案对比分析.md
 * 参考实现：@marcfargas/pi-powershell (spawn+shell:false 模式)
 *          Hermes code_execution_tool.py (env 擦洗、ANSI strip)
 */

import type { ExtensionAPI, ExtensionContext, AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { spawn } from "child_process";
import { writeFileSync, mkdirSync, unlinkSync, existsSync, readFileSync } from "node:fs";
import { join, dirname, resolve as pathResolve } from "node:path";
import { randomUUID } from "node:crypto";
import { platform } from "node:os";

// ═══════════════════════════════════════════════════════════════
// 常量
// ═══════════════════════════════════════════════════════════════

/** 执行超时 (ms) */
const TIMEOUT_MS = 60_000;

/** stdout 超过此字节数则完整落盘 .log + 返回预览 */
const MAX_STDOUT_BYTES = 10_240; // 10KB

/** 超长输出预览字符数 */
const PREVIEW_CHARS = 1000;

/** 白名单前缀 — 仅通过这些前缀的环境变量进入子进程 */
const SAFE_PREFIXES = [
  "PATH", "HOME", "USER", "LANG", "LC_", "TEMP", "TMP",
  "PYTHON", "VIRTUAL_ENV", "CONDA", "XDG_", "TERM",
  // Windows 系统必需
  "SYSTEM", "WINDIR", "COMSPEC", "PATHEXT",
  "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE",
  "HOMEPATH", "PROGRAM", "COMPUTERNAME", "USERNAME", "USERDOMAIN",
];

/** 黑名单关键词 — 含这些的变量一律不传入子进程 */
const SECRET_SUBSTRINGS = [
  "KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL",
  "AUTH", "DSN", "WEBHOOK", "CERT",
];

/** ANSI 转义序列正则 */
const ANSI_REGEX = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

// ═══════════════════════════════════════════════════════════════
// 类型定义
// ═══════════════════════════════════════════════════════════════

export interface ExecutePythonOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  ok: boolean;
  timedOut?: boolean;
  scriptPath: string;
  logPath?: string;
}

// ═══════════════════════════════════════════════════════════════
// .env 读取
// ═══════════════════════════════════════════════════════════════

/**
 * 从 cwd 向上递归查找 .env 文件。
 * 返回找到的第一个 .env 路径，或 null。
 */
function findEnvFile(cwd: string): string | null {
  let dir = pathResolve(cwd);
  while (true) {
    const envPath = join(dir, ".env");
    if (existsSync(envPath)) return envPath;
    const parent = dirname(dir);
    if (parent === dir) break; // 已到根目录
    dir = parent;
  }
  return null;
}

/**
 * 解析 .env 文件为键值对。
 * 支持：注释 (#)、引号值、"=" 分隔。
 */
function parseEnvFile(path: string): Record<string, string> {
  const content = readFileSync(path, "utf-8");
  const result: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    // 去除首尾引号（单引号或双引号）
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) result[key] = value;
  }
  return result;
}

// ═══════════════════════════════════════════════════════════════
// 环境变量擦洗（借鉴 Hermes _scrub_child_env）
// ═══════════════════════════════════════════════════════════════

/**
 * 生成安全的子进程环境变量。
 *
 * 规则（按优先级）：
 *  1. 黑名单关键词拦截（SECRET/KEY/TOKEN 等）— 最高优先级
 *  2. 白名单前缀通过（PATH/HOME/SYSTEM 等）
 *  3. 注入 PYTHONIOENCODING + PYTHONUTF8 + PYTHONUNBUFFERED
 */
function scrubChildEnv(sourceEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;

    const upperKey = key.toUpperCase();

    // 黑名单关键词拦截（最高优先级）
    if (SECRET_SUBSTRINGS.some((s) => upperKey.includes(s))) continue;

    // 白名单前缀通过
    if (SAFE_PREFIXES.some((p) => upperKey.startsWith(p))) {
      scrubbed[key] = value;
      continue;
    }
    // 不在白名单也不在黑名单的变量 → 不传入子进程
  }

  // 注入 Python 编码保障变量
  scrubbed["PYTHONIOENCODING"] = "utf-8";   // stdin/stdout/stderr 编码
  scrubbed["PYTHONUTF8"] = "1";             // 源码文件编码 (PEP 540)
  scrubbed["PYTHONUNBUFFERED"] = "1";       // 禁用缓冲 → 真正流式输出

  return scrubbed;
}

// ═══════════════════════════════════════════════════════════════
// 后处理
// ═══════════════════════════════════════════════════════════════

/** 剥离 ANSI 终端转义序列 */
function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

/** 遮掩可能泄露的敏感信息（API key、token 等） */
function redactSensitive(text: string): string {
  let result = text;
  // OpenAI/通用 API key: sk-...
  result = result.replace(/(sk-[a-zA-Z0-9]{16,})/g, "***REDACTED***");
  // JWT tokens: eyJ...
  result = result.replace(/(eyJ[a-zA-Z0-9\-_]{20,}\.[a-zA-Z0-9\-_]+\.[a-zA-Z0-9\-_]+)/g, "***REDACTED***");
  // Bearer tokens
  result = result.replace(/(bearer\s+)[a-zA-Z0-9\-_\.]{20,}/gi, "$1***REDACTED***");
  // key=value / key:value 模式中的敏感值
  result = result.replace(
    /((?:api[_-]?key|apikey|secret|token|password|credential)[\s:=]+["']?)[^"'\s\r\n]{8,}(["']?)/gi,
    "$1***REDACTED***$2",
  );
  return result;
}

// ═══════════════════════════════════════════════════════════════
// 核心执行逻辑
// ═══════════════════════════════════════════════════════════════

/**
 * 执行 Python 代码。严格遵循最终执行蓝图（7 步）。
 *
 * ① 读取 .env 的 PI_PYTHON_PATH → 找不到直接 fail
 * ② 落盘到 .pi_temp/temp_script_xxx.py（无 BOM UTF-8）
 * ③ env 安全擦洗 → 注入 PYTHONIOENCODING/PYTHONUTF8/PYTHONUNBUFFERED
 * ④ spawn(PI_PYTHON_PATH, [tempFile], { shell: false })
 * ⑤ stdout > 10KB → 完整保存 .log + 返回预览
 * ⑥ 后处理：strip_ansi + redact_sensitive
 * ⑦ 清理：仅 exitCode===0 && !timedOut → unlink(tempFile)
 */
async function executePythonCode(
  code: string,
  projectRoot: string,
): Promise<ExecutePythonOutput> {
  // ── ① 读取 .env ──
  const envPath = findEnvFile(projectRoot);
  if (!envPath) {
    return {
      exitCode: -1,
      stdout: "",
      stderr: `❌ 未找到 .env 文件。请在项目根目录或上级目录创建 .env 并配置 PI_PYTHON_PATH=C:\\path\\to\\python.exe`,
      ok: false,
      scriptPath: "",
    };
  }

  const envVars = parseEnvFile(envPath);
  const pythonPath = envVars["PI_PYTHON_PATH"];
  if (!pythonPath) {
    return {
      exitCode: -1,
      stdout: "",
      stderr: `❌ .env 中未配置 PI_PYTHON_PATH。请在 ${envPath} 中添加：\nPI_PYTHON_PATH=C:\\path\\to\\python.exe`,
      ok: false,
      scriptPath: "",
    };
  }
  if (!existsSync(pythonPath)) {
    return {
      exitCode: -1,
      stdout: "",
      stderr: `❌ PI_PYTHON_PATH 指向的 Python 不存在: ${pythonPath}\n请检查 .env 中的路径是否正确。`,
      ok: false,
      scriptPath: "",
    };
  }

  // ── ② 落盘脚本 ──
  const tempDir = join(projectRoot, ".pi_temp");
  if (!existsSync(tempDir)) {
    mkdirSync(tempDir, { recursive: true });
    // Windows: 设置隐藏属性（后台执行，不阻塞）
    if (platform() === "win32") {
      spawn("attrib", ["+h", tempDir], { shell: false, windowsHide: true }).unref();
    }
  }

  const scriptId = randomUUID().slice(0, 8);
  const scriptPath = join(tempDir, `temp_script_${scriptId}.py`);
  // 无 BOM UTF-8，仅靠 PYTHONUTF8=1 环境变量
  writeFileSync(scriptPath, code, "utf-8");

  // ── ③ 环境变量擦洗 ──
  const scrubbedEnv = scrubChildEnv(process.env);

  // ── ④ spawn 执行 ──
  return new Promise((resolve) => {
    const child = spawn(pythonPath, [scriptPath], {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],  // stdin 隔离
      shell: false,                        // 根除引号解析错误
      windowsHide: true,
      env: scrubbedEnv,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let forceKillId: ReturnType<typeof setTimeout> | null = null;

    // 统一的收尾函数
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      if (forceKillId) clearTimeout(forceKillId);

      // ── ⑥ 后处理 ──
      stdout = stripAnsi(stdout);
      stdout = redactSensitive(stdout);
      stderr = stripAnsi(stderr);
      stderr = redactSensitive(stderr);

      const exitCode = child.exitCode ?? -1;
      const ok = exitCode === 0 && !timedOut;

      // ── ⑤ 输出截断处理 ──
      let finalStdout: string;
      let logPath: string | undefined;

      if (Buffer.byteLength(stdout, "utf-8") > MAX_STDOUT_BYTES) {
        // 完整落盘 .log
        const logId = randomUUID().slice(0, 8);
        const outputLogPath = join(tempDir, `output_${logId}.log`);
        writeFileSync(outputLogPath, stdout, "utf-8");
        logPath = outputLogPath;

        // 返回预览 + 路径提示
        const preview = stdout.slice(0, PREVIEW_CHARS);
        const totalBytes = Buffer.byteLength(stdout, "utf-8");
        finalStdout =
          preview +
          `\n\n[... 完整输出已保存至: ${outputLogPath}，共 ${totalBytes.toLocaleString()} 字节。可用 read_file 读取完整日志。]`;
      } else {
        finalStdout = stdout || "(无输出)";
      }

      // exitCode !== 0 时 stderr 合并到 stdout 尾部
      if (exitCode !== 0 && stderr.trim()) {
        finalStdout += `\n\n--- stderr ---\n${stderr}`;
      }

      // 超时提示
      if (timedOut) {
        finalStdout += `\n\n⏰ 执行超时（${TIMEOUT_MS / 1000}s），进程已被终止。`;
      }

      // ── ⑦ 清理判决 ──
      if (ok) {
        // 完美成功 → 删除脚本
        try {
          unlinkSync(scriptPath);
        } catch {
          // 删除失败不影响返回
        }
      } else {
        // 异常/超时 → 保留现场 + 路径提示
        finalStdout += `\n\n[系统提示：现场代码保留至: ${scriptPath}]`;
      }

      resolve({
        exitCode,
        stdout: finalStdout,
        stderr,
        ok,
        timedOut: timedOut || undefined,
        scriptPath,
        logPath,
      });
    };

    // ── 超时控制（两阶段僵尸进程清理）──
    timeoutId = setTimeout(() => {
      timedOut = true;

      if (platform() === "win32") {
        // Windows 两阶段：
        // 阶段1: taskkill（不含 /F）→ 尝试优雅终止
        const gracefulKill = spawn(
          "taskkill",
          ["/PID", String(child.pid)],
          { shell: false, windowsHide: true },
        );
        gracefulKill.on("close", () => {
          // 阶段2: 等待 3s 后强杀进程树
          forceKillId = setTimeout(() => {
            spawn(
              "taskkill",
              ["/F", "/T", "/PID", String(child.pid)],
              { shell: false, windowsHide: true },
            );
          }, 3000);
        });
        gracefulKill.on("error", () => {
          // taskkill 失败（进程可能已退出），直接强杀
          spawn(
            "taskkill",
            ["/F", "/T", "/PID", String(child.pid)],
            { shell: false, windowsHide: true },
          );
        });
      } else {
        // Unix: SIGTERM → 3s → SIGKILL
        child.kill("SIGTERM");
        forceKillId = setTimeout(() => {
          child.kill("SIGKILL");
        }, 3000);
      }
    }, TIMEOUT_MS);

    // ── 流式收集输出 ──
    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString("utf-8");
    });

    child.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString("utf-8");
    });

    child.on("close", () => finish());

    child.on("error", (err) => {
      stderr += `执行失败: ${err.message}`;
      finish();
    });
  });
}

// ═══════════════════════════════════════════════════════════════
// 工具注册
// ═══════════════════════════════════════════════════════════════

const ExecutePythonParams = Type.Object({
  code: Type.String({
    description:
      "Python 代码字符串。无需添加 UTF-8 编码声明或路径处理 — 扩展自动处理编码和执行环境。执行超时固定 60s。",
  }),
});

/**
 * 注册 execute_python 工具到 Pi agent。
 */
export function registerExecutePythonTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "execute_python",
    label: "Execute Python",
    description: `在安全隔离的环境中执行 Python 代码。

核心特性：
- 绕过所有 shell，根除引号解析错误和编码乱码
- 自动 UTF-8 编码（PYTHONIOENCODING + PYTHONUTF8）
- 安全环境变量擦洗（过滤 KEY/TOKEN/SECRET 等敏感信息）
- 超长输出完整落盘 .log + 返回预览（不粗暴截断）
- 异常脚本保留现场供复盘
- 60s 超时 + 两阶段进程树清理

前置条件：
- 项目 .env 中配置 PI_PYTHON_PATH=C:\\\\path\\\\to\\\\python.exe
- Python 3.7+（支持 PYTHONUTF8=1）

注意：
- 仅执行纯 Python 代码，不支持 shell 命令混用（shell 命令请用 powershell/bash）
- 脚本落盘到项目 .pi_temp/ 隐藏目录
- 完美成功自动清理脚本，异常保留供 read_file 验尸`,
    parameters: ExecutePythonParams,

    async execute(
      _toolCallId: string,
      params: { code: string },
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionContext,
    ): Promise<AgentToolResult> {
      const startTime = Date.now();
      const { code } = params;

      // 空代码快速返回
      if (!code || !code.trim()) {
        return {
          content: [{ type: "text", text: "❌ 未提供 Python 代码" }],
          details: { ok: false, exitCode: -1 },
        };
      }

      const result = await executePythonCode(code, ctx.cwd);

      const duration = Date.now() - startTime;

      // 构建返回信息
      return {
        content: [{ type: "text", text: result.stdout }],
        details: {
          ok: result.ok,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          durationMs: duration,
          scriptPath: result.scriptPath,
          logPath: result.logPath,
        },
      };
    },
  });
}