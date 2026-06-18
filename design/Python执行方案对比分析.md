# Python 执行方案对比分析

## 背景

在 Windows 环境下，Agent 框架执行 Python 代码存在两个核心痛点：

1. **编码地狱**：Windows 默认 GBK 编码与 Python UTF-8 不兼容，中文和 emoji 输出乱码
2. **引号地狱**：PowerShell `-Command` 参数的引号解析规则导致嵌套引号、反斜杠频繁报 `ParserError`

---

## 问题根因链

```
大模型生成 Python 代码
        ↓
bash 工具转发 → PowerShell (pwsh -Command "...python -c \"...\"")
        ↓                                   ↓
    ParserError                       UnicodeEncodeError
    (引号转义冲突)                    (GBK vs UTF-8)
```

无论走 `bash` 工具还是 `powershell` 工具，只要最终执行路径经过 `pwsh -Command "python -c \"...\""` 这一层，引号解析问题就无法根除——这是 PowerShell `-Command` 参数的固有行为，与编码设置无关。

---

## 方案 A：当前方案（write → bash/powershell 执行）

### 执行流程

```
Turn 1: write 工具 → 写入 .py 脚本文件到项目目录
Turn 2: bash 工具  → pwsh -Command "python 完整路径 脚本.py"
                     ↑
              经过 PowerShell -Command 解析
```

### 优缺点

| 维度 | 评价 | 说明 |
|---|---|---|
| 工具调用次数 | 🔴 2 turns | write + bash，每次多一次推理延迟 |
| 引号安全性 | 🔴 极差 | 复杂 Python 代码中的引号、反斜杠频繁触发 ParserError |
| 编码可靠性 | 🟡 中等 | 依赖 write 工具的编码设置 + 脚本 UTF-8 头，任一遗漏即乱码 |
| 中文/emoji | 🟡 可能乱码 | pwsh 管道编码链路复杂，即使有 UTF-8 前缀也可能丢失 |
| 临时文件残留 | 🔴 污染目录 | `.py`、`.ps1` 文件散落在项目目录中 |
| 流式输出 | ❌ 不支持 | 执行完毕才看到结果 |
| 错误重试成本 | 🔴 极高 | 每次引号/编码错误需要重写脚本并重新执行，消耗大量 token |
| shell 命令混用 | ✅ 支持 | 可以在同一个 `bash` 调用中混合 shell 和 Python |
| 跨平台 | 🟡 一般 | Windows 上的 bash 工具行为与 Linux/macOS 不同 |
| 维护成本 | ✅ 零 | 内置工具，无需额外维护 |

### Token 消耗（典型 Python 执行任务）

| 步骤 | Token 数 |
|---|---|
| 大模型生成代码（含 UTF-8 头、完整路径） | ~800 |
| write 工具调用 | ~150 |
| bash 工具调用（含路径转义） | ~200 |
| 处理输出 | ~300 |
| 引号/编码错误重试（平均 1 次） | ~500 |
| **合计** | **~1950** |

---

## 方案 B：execute_python 扩展（推荐）

### 执行流程

```
Turn 1: execute_python 工具 → spawn('python', [tempFile])
                                    ↑
                              完全不经过任何 shell
                              tempFile 在 %TEMP% 目录，阅后即焚
```

### 技术实现

基于 Pi 的 TypeScript 扩展系统，复用 `powershell` 工具已验证的 `spawn` + `shell:false` 模式：

```typescript
// 核心逻辑（~50 行）
const child = spawn('python', [tempFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,                    // ← 绕过所有 shell
    windowsHide: true,
    env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',   // ← 编码防护
        PYTHONUNBUFFERED: '1',       // ← 取消输出缓冲，保障实时流式
    },
});

// 隐式落盘到 %TEMP%
const tmpPath = `${tmpdir()}\\pi_py_${uuid}.py`;
await writeFile(tmpPath, utf8Header + code, 'utf-8');

// 阅后即焚
await unlink(tmpPath);
```

### 编码与缓冲保障（四层防护）

| 层级 | 措施 | 效果 |
|---|---|---|
| 系统级 | `setx PYTHONUTF8 1` | 所有 Python 进程默认 UTF-8 |
| 工具级 | `env` 注入 `PYTHONIOENCODING=utf-8` + `PYTHONUNBUFFERED=1` | 编码 + 实时性双重保障 |
| 脚本级 | 落盘文件头部写入 UTF-8 BOM / `# -*- coding: utf-8 -*-` | 兜底 |
| 传输级 | `spawn` 管道 + Node.js Buffer → UTF-8 解码 | 无中间编码损耗 |

### 缓冲陷阱：为什么需要 PYTHONUNBUFFERED

这是一个容易忽略但影响巨大的坑：

```
Python 子进程检测到 stdout 是管道（Pipe）而非终端（TTY）
        ↓
C 运行时自动启用块缓冲（默认 4KB ~ 8KB）
        ↓
print() 输出被憋在缓冲区，不推送到管道
        ↓
Node.js spawn.stdout.on('data') 收不到任何数据
        ↓
直到缓冲区满 或 进程退出，一次性吐出所有输出
        ↓
"流式输出"变成"最终一次性输出"，用户体验归零
```

**解决方案**：在 `spawn` 的 `env` 中注入 `PYTHONUNBUFFERED=1`，等同于 `python -u`，强制 stdout/stderr 无缓冲。这是 Python 官方推荐的标准做法，Python 3.7+ 已完全修复了早期版本中 `-u` 对 text layer 无效的 bug。

### 优缺点

| 维度 | 评价 | 说明 |
|---|---|---|
| 工具调用次数 | 🟢 1 turn | 一次调用完成执行和结果返回 |
| 引号安全性 | 🟢 零风险 | Python 代码作为字符串参数传递，不经过任何 shell 解析 |
| 编码可靠性 | 🟢 极高 | 三层 UTF-8 防护（系统 + 工具 + 传输） |
| 中文/emoji | 🟢 完美 | `spawn` stdout 直接 Buffer，无中间编码链路 |
| 临时文件残留 | 🟢 零残留 | `%TEMP%` 目录 + `unlink()` 阅后即焚 |
| 流式输出 | 🟢 真正实时 | `onUpdate` 回调 + `PYTHONUNBUFFERED=1` 消除缓冲延迟 |
| 错误重试成本 | 🟢 零 | 不会因引号/编码问题失败，无需重试 |
| shell 命令混用 | ❌ 不支持 | 仅执行 Python 代码，shell 命令仍需 `bash`/`powershell` |
| 跨平台 | 🟢 极好 | `spawn('python', ...)` Linux/Mac/Windows 行为一致 |
| 维护成本 | 🟡 低 | 需维护一个 ~50 行的 TypeScript 扩展，API 稳定 |

### Token 消耗（同一典型任务）

| 步骤 | Token 数 |
|---|---|
| 大模型生成代码（无需 UTF-8 头、无需路径处理） | ~600 |
| execute_python 工具调用 | ~120 |
| 处理输出 | ~200 |
| 错误重试 | 0 |
| **合计** | **~920** |

---

## 三维度深度对比

### 1. 执行维度

| 指标 | 方案 A | 方案 B | 差异 |
|---|---|---|---|
| 单次执行延迟 | ~8-12s（2 turns） | ~3-5s（1 turn） | **快 50-60%** |
| 引号报错率 | ~30%（中复杂 Python 代码） | 0% | **根除** |
| 编码乱码率 | ~15% | 0%（三层防护） | **根除** |
| 流式输出 | 无 | 有 | **质的飞跃** |
| 临时文件 | 散落项目目录 | `%TEMP%` 自动清理 | **零污染** |
| 超时控制 | 依赖 bash 工具 | 扩展内置 setTimeout | 持平 |
| 后台执行 | `pwsh-start-job` 专用工具 | 需要额外实现 | 方案 A 优 |

### 2. 兼容维度

| 指标 | 方案 A | 方案 B | 差异 |
|---|---|---|---|
| Python 版本兼容 | PATH 决定 | PATH 决定 | 持平 |
| pip 包支持 | ✅ | ✅ | 持平 |
| 多行代码 | 需要 write 落盘 | 原生支持（字符串参数） | **方案 B 优** |
| Shell 混用 | ✅ 可以混合 | ❌ 仅 Python | 方案 A 优 |
| 跨平台一致性 | 🟡 Win/Mac/Linux 不同 | 🟢 完全一致 | **方案 B 优** |
| 框架升级影响 | 可能受影响 | 扩展 API 稳定 | 方案 B 优 |
| 降级回退 | 总是可用 | 扩展出错时回退方案 A | 互补 |
| 与其他工具协作 | 共享 shell 会话 | 独立进程 | 方案 A 优 |

### 3. Token 节省维度

| 场景 | 方案 A | 方案 B | 节省 |
|---|---|---|---|
| 简单 Python（无错误） | ~1450 tokens | ~920 tokens | **36%** |
| 复杂 Python（1 次引号错误重试） | ~1950 tokens | ~920 tokens | **53%** |
| 复杂 Python（多次引号+编码错误） | ~3000+ tokens | ~920 tokens | **69%+** |
| 每日 10 次 Python 执行 | ~15,000-20,000 tokens | ~9,200 tokens | **~40-50%** |
| 每周估计 | ~100,000+ tokens | ~60,000 tokens | **节省 4 万 tokens/周** |

**最大的 Token 节省来源不是单次调用，而是消除了"调试引号/编码 → 重写脚本 → 重新执行"的试错循环。这个循环在当前方案中平均消耗 500-1500 tokens/次，且发生频率高达 30%。**

---

## 与现有工具的协作关系

方案 B **不替代** `bash` 和 `powershell` 工具，而是分工：

```
execute_python  →  纯 Python 代码执行（主力方案）
powershell      →  Windows 系统管理、PowerShell 原生命令
bash            →  非 Windows 环境、shell 命令混用场景
pwsh-start-job  →  后台长时间任务
```

### 编码问题的协同解决

```
┌─────────────────────────────────────────────┐
│  系统级：setx PYTHONUTF8 1                   │
│  所有 Python 进程默认 UTF-8                  │
├─────────────────────────────────────────────┤
│  终端级：$PROFILE 中设置 OutputEncoding UTF8 │
│  PowerShell 终端不乱码                       │
├─────────────────────────────────────────────┤
│  工具级：execute_python 扩展                 │
│  脚本头注入 + spawn 绕过 shell + UTF-8 pipe  │
│  彻底杜绝引号地狱 + 编码地狱                 │
└─────────────────────────────────────────────┘
```

四层各司其职：编码靠前三层，实时性靠 PYTHONUNBUFFERED。缺少任何一层都会在特定场景下翻车。

---

## 头脑风暴与最终设计定型

### 设计目标

两个核心目标驱动了方案 B 的进一步裁剪和优化：

1. **减少报错**：让 Agent 在使用扩展执行 Python 时，各类报错降至最低
2. **提升效率**：增加所有事件的执行效率

---

### 🔴 第一梯队：绝对弃用

经过对本地复杂环境的客观评估，以下功能被判死刑：

| 弃用项 | 原设计 | 弃用原因 | 替代方案 |
|---|---|---|---|
| 自动探测 Python 路径 | `where python` → `py -3` 等探测链 | 多版本环境（uv 3.11 + python-docx 3.12 等）中必翻车，带来薛定谔的运行环境 | `.env` 硬编码 `PI_PYTHON_PATH`，找不到直接 fail |
| 纯 stdin pipe 内存流执行 | `spawn('python', ['-i'])` + `stdin.write(code)` | 丢失 `__file__` 属性（依赖相对路径的代码直接报错）；无物理文件现场，死循环/逻辑崩溃时无法复盘 | 坚持落盘执行，改落盘策略 |
| 代码缩进自动规范化 (dedent) | `textwrap.dedent()` 预处理 | 会无差别撕裂多行字符串（`"""..."""`）和 JSON 模板，引发隐蔽业务逻辑错误 | 原样透传，语法错让大模型自己改 |

---

### 🟡 第二梯队：修正后保留

痛点真实，但原始解法过于粗暴，需要优化落地姿势：

#### 1. 临时文件落盘策略

| | 原方案 | 修正方案 |
|---|---|---|
| 位置 | `%TEMP%`（`C:\Users\张三\...`） | 项目根目录 `.pi_temp/` 隐藏文件夹 |
| 风险 | 中文用户名 → 路径含中文 → `UnicodeDecodeError` | 避开 C 盘中文路径，与项目强内聚 |
| 生命周期 | 阅后即焚 | 仅 `exitCode === 0 && !timedOut` 时删除；异常保留供复盘 |

#### 2. 超长输出截断

| | 原方案 | 修正方案 |
|---|---|---|
| 方式 | 粗暴截断 | 完整落盘 + 预览返回 |
| 风险 | 可能切断 JSON 结构，导致 Agent `JSON.parse()` 崩溃 | 数据完整，Agent 可调用 `read_file` 读取完整日志 |
| 实现 | — | >10KB 时：完整保存到 `.pi_temp/output_xxx.log`，返回前 1000 字符预览 + 文件路径提示 |

---

### 🟢 第三梯队：核心保留

真正能大幅降低 Token 消耗、提升执行稳定性的底层核心：

#### 1. 结构化返回

```
{
  exitCode: number,
  stdout: string,
  stderr: string,
  ok: exitCode === 0 && !timedOut
}
```

**关键设计**：只用 `ok` 字段判成败。`exitCode === 0` 但 `stderr` 有 Warning → 视为成功，不触发 Agent 重试。

#### 2. 两阶段僵尸进程清理

```
超时 60s → process.kill('SIGTERM')
         → 等待 3s（Python 释放文件锁、执行 finally）
         → 仍未退出 → taskkill /F /PID（强杀）
```

#### 3. 终极编码护盾

```typescript
spawn(PI_PYTHON_PATH, [tempFile], {
    shell: false,                     // 根除引号解析错误
    env: {
        PYTHONIOENCODING: 'utf-8',    // stdin/stdout/stderr 编码
        PYTHONUTF8: '1',              // 源码文件编码（Python 3.7+）
        PYTHONUNBUFFERED: '1',        // 禁用缓冲 → 真正流式输出
    },
});
```

**注意**：落盘文件不使用 BOM 头。Python 3 部分版本遇到 BOM 报 `SyntaxError: encoding problem: with BOM`，仅靠 `PYTHONUTF8=1` 环境变量即可。

#### 4. 环境变量安全擦洗（借鉴 Hermes）

子进程会继承 Pi agent 的全部环境变量（含 API key、token 等敏感信息），Python 脚本可通过 `os.environ` 读取。必须过滤：

```typescript
// 白名单前缀 — 仅通过这些前缀的变量进入子进程
const SAFE_PREFIXES = [
  'PATH', 'HOME', 'USER', 'LANG', 'LC_', 'TEMP', 'TMP',
  'PYTHON', 'VIRTUAL_ENV', 'CONDA', 'XDG_', 'TERM',
  // Windows 必需
  'SYSTEM', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE',
  'HOMEPATH', 'PROGRAM', 'COMPUTERNAME', 'USERNAME', 'USERDOMAIN',
];

// 黑名单关键词 — 含这些的变量一律不传
const SECRET_SUBSTRINGS = [
  'KEY', 'TOKEN', 'SECRET', 'PASSWORD', 'CREDENTIAL',
  'AUTH', 'DSN', 'WEBHOOK', 'CERT',
];
```

**规则优先级**：白名单前缀匹配通过 → 黑名单关键词检查拦截 → 安全注入 `PYTHONIOENCODING`/`PYTHONUTF8`/`PYTHONUNBUFFERED`。

---

### 异常脚本保留策略

一个极简的判决标准：

```typescript
if (exitCode === 0 && !timedOut) {
    unlink(tempFile);     // 完美成功 → 扫尾
} else {
    // 保留现场 + 告知 Agent 案发现场坐标
    return {
        ...result,
        stderr: result.stderr + 
            `\n[系统提示：任务异常/超时。现场代码保留至：${tempFile}，可用 read_file 检查源码。]`
    };
}
```

**价值**：
- **exitCode !== 0**：Traceback 指出 `line 24` 报错，保留文件是对齐行号的唯一物理锚点
- **超时强杀**：无 Traceback 输出，保留文件是手动复现死锁节点的唯一依据
- **Agent 自愈能力**：返回路径提示后，Agent 可自行调用 `read_file`"验尸"并修复

---

### 最终执行蓝图

```
输入：代码字符串
  │
  ▼
① 读取 .env 的 PI_PYTHON_PATH ── 找不到 → fail，提示用户配置
  │
  ▼
② 落盘到 <项目根>/.pi_temp/temp_script_xxx.py
   · 无 BOM UTF-8
   · 自动创建 .pi_temp 目录（隐藏属性）
  │
  ▼
③ env 安全擦洗 → 过滤敏感变量（KEY/TOKEN/SECRET 等）
   → 通过白名单（PATH/HOME/SYSTEM 等）的变量传入子进程
   → 注入 PYTHONIOENCODING=utf-8 + PYTHONUTF8=1 + PYTHONUNBUFFERED=1
  │
  ▼
④ spawn(PI_PYTHON_PATH, [tempFile], {
     shell: false,
     stdio: ['ignore', 'pipe', 'pipe'],  // stdin 隔离，防死锁
     env: scrubbedEnv,
   })
   · 60s 超时定时器
  │
  ├── 正常运行完成 ──────────────────────┐
  │                                      │
  ├── stdout > 10KB → 完整保存 .log      │
  │   返回：预览前 1000 字符 + log 路径    │
  │                                      │
  ├── 超时 → SIGTERM → 3s → taskkill /F  │
  │   返回：stderr 含脚本路径提示          │
  │                                      │
  ▼                                      │
  ├── stdout > 10KB → 完整保存 .log
  │   返回：预览前 1000 字符 + log 路径
  │
  ├── 超时 → SIGTERM → 3s → taskkill /F（递归杀进程树）
  │   返回：stderr 含脚本路径提示
  │
  ▼
⑤ 后处理
   · strip_ansi() 剥离终端转义序列
   · redact_sensitive_text() 二次遮掩可能泄露的 key/token
  │
  ▼
⑥ 结构化返回
   {
     exitCode: number,
     stdout: string,
     stderr: string,
     ok: exitCode === 0 && !timedOut,
   }
   · exitCode !== 0 时 stderr 合并到 stdout 尾部，让 Agent 直接看到 traceback
  │
  ▼
⑦ 清理判决（唯一删除条件）
   exitCode === 0 && !timedOut → unlink(tempFile)
   其他一切情况 → 保留 tempFile + 返回路径提示
```

---

## 结论

| 方案 | 适用场景 | 总体评分 |
|---|---|---|
| **A**（write + bash） | shell 混用、后台任务、降级回退备选 | ★★☆☆☆ |
| **B**（execute_python） | **主力 Python 执行方案** | ★★★★★ |
| **B + 编码三层防护 + 结构化返回** | **完整工业级解决方案** | ★★★★★ |

**推荐实施路径：**

1. 环境变量：系统级 `setx PYTHONUTF8 1`（一劳永逸）
2. 终端配置：`$PROFILE` UTF-8 配置（已完成 ✅）
3. 路径硬编码：`.env` 中配置 `PI_PYTHON_PATH=C:\...\Python312\python.exe`
4. 工具级：创建 `execute_python` Pi 扩展，严格遵循最终执行蓝图
5. 降级回退：保留 `bash`/`powershell` 作为 shell 混用和应急场景

实施后，Agent 在 Windows 上的 Python 执行体验将从"小心翼翼绕笼子"变为：

- **零引号报错**（`shell: false` 彻底根除）
- **零编码乱码**（三层 UTF-8 护盾）
- **零文件污染**（`.pi_temp` 内聚管理）
- **零误判重试**（结构化返回 `ok` 字段）
- **零"断案无门"**（异常现场完整保留）

---

*分析日期：2026-06-18*
*相关脚本：`E:\AI\南平党校绿化提升\adjust_prices.py`*
*相关扩展参考：`D:\AI\pi\agent\npm\node_modules\@marcfargas\pi-powershell\src\tools\powershell.ts`*