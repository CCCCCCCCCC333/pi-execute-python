# execute_python — Pi 扩展

> ⚠️ **归档声明（2026-06-26）**  
> 此插件已无实际使用价值。当初为解决 Windows 下 Python 执行的"引号地狱"和"编码地狱"而写，现因环境切换为 Git Bash + 系统级 `PYTHONIOENCODING=utf-8` 环境变量，问题已从根源解决。保留此仓库作为**小白第一次 vibe coding 的成果存档**，不做后续维护。  
> —— [CCCCCCCCCC333](https://github.com/CCCCCCCCCC333)


为 [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent) 提供安全的 Python 代码执行能力。根除 Windows 环境下 Python 执行的**引号地狱**和**编码地狱**两大核心痛点。

## 背景

在 Windows 上，Agent 执行 Python 代码的传统路径是 `write 脚本 → bash/powershell 执行`，经过 `pwsh -Command "python -c \"...\""` 这一层时，PowerShell 的 `-Command` 参数引号解析规则导致：

| 痛点 | 根因 | 表现 |
|---|---|---|
| 引号地狱 | `pwsh -Command` 参数解析 | 嵌套引号/反斜杠频繁触发 `ParserError`，报错率 ~30% |
| 编码地狱 | Windows 默认 GBK vs Python UTF-8 | 中文/emoji 输出 `UnicodeEncodeError`，乱码率 ~15% |

`execute_python` 扩展通过 `spawn` + `shell: false` 彻底绕过所有 shell 解析层，直接从 Node.js 管道对接 Python 进程，一举根除两个地狱。

## 设计过程

完整设计文档见 [`design/Python执行方案对比分析.md`](design/Python执行方案对比分析.md)。

### 四阶段演进

```
① 方案对比分析
  方案 A: write → bash/powershell（现状，2 turns，引号乱码高频重试）
  方案 B: execute_python 扩展（1 turn，零报错）
        ↓
② 头脑风暴
  两个设计目标：减少报错 + 提升效率
        ↓
③ 三梯队裁剪
  🔴 第一梯队（弃用）：自动探测 Python、stdin pipe、dedent 预处理
  🟡 第二梯队（修正）：落盘位置从 %TEMP% → .pi_temp/、截断策略修正
  🟢 第三梯队（保留）：结构化返回、两阶段杀进程、UTF-8 三层护盾、env 擦洗
        ↓
④ 最终执行蓝图（7 步）→ 见下方
```

### 最终执行蓝图（7 步）

```
输入：代码字符串
  │
  ▼
① 读取 .env 的 PI_PYTHON_PATH ── 找不到 → fail，提示用户配置
  │
  ▼
② 落盘到 <项目根>/.pi_temp/temp_script_xxx.py
   · 无 BOM UTF-8 · 自动创建 .pi_temp 目录（隐藏属性）
  │
  ▼
③ env 安全擦洗 → 白名单前缀通过 + 黑名单关键词拦截
   → 注入 PYTHONIOENCODING=utf-8 + PYTHONUTF8=1 + PYTHONUNBUFFERED=1
  │
  ▼
④ spawn(PI_PYTHON_PATH, [tempFile], {
     shell: false, stdio: ['ignore','pipe','pipe'], env: scrubbedEnv })
   · 60s 超时定时器
  │
  ├── stdout > 10KB → 完整保存 .pi_temp/output_xxx.log + 返回预览前 1000 字符
  ├── 超时 → taskkill /PID → 3s → taskkill /F /T /PID（递归杀进程树）
  │
  ▼
⑤ 后处理
   · strip_ansi() — 剥离终端转义序列
   · redact_sensitive_text() — 遮掩 API key/token 等敏感信息
  │
  ▼
⑥ 结构化返回
   { exitCode, stdout, stderr, ok, timedOut?, scriptPath, logPath? }
   · exitCode !== 0 时 stderr 合并到 stdout 尾部
  │
  ▼
⑦ 清理判决
   exitCode === 0 && !timedOut → unlink(tempFile)  ✅
   其他一切情况 → 保留脚本 + 返回路径提示供 read_file 验尸  🔍
```

## 技术架构

```
大模型生成 Python 代码
        │
        ▼
execute_python 工具调用（1 turn）
        │
        ▼
index.ts → registerExecutePythonTool()
        │
        ▼
execute-python.ts
  ├── findEnvFile()       → 向上递归查找 .env
  ├── parseEnvFile()       → 解析键值对
  ├── scrubChildEnv()      → 白名单+黑名单 env 擦洗
  ├── stripAnsi()          → ANSI 转义剥离
  ├── redactSensitive()    → 敏感信息遮掩
  └── executePythonCode()  → spawn(shell: false) 核心执行

            ▼
    spawn('python', [tempFile], {
        shell: false,          ← 根除引号解析错误
        stdio: ['ignore','pipe','pipe'], ← stdin 隔离
        env: {
            PYTHONIOENCODING: 'utf-8',  ← 三层 UTF-8 护盾
            PYTHONUTF8: '1',
            PYTHONUNBUFFERED: '1',      ← 真正流式输出
        }
    })
            ▼
    结构化返回 + 智能清理
```

### 参考实现

| 来源 | 借鉴内容 |
|---|---|
| [`@marcfargas/pi-powershell`](references/pi-powershell/) | `spawn` + `shell: false` 模式、`pi.registerTool()` API |
| [Hermes `code_execution_tool.py`](references/hermes/) | `_scrub_child_env()` 环境变量擦洗、ANSI strip、head+tail 截断策略 |
| [Pi Extensions 文档](https://github.com/earendil-works/pi-coding-agent/blob/main/docs/extensions.md) | 扩展注册 API、TypeBox 参数 schema、生命周期事件 |

## 目录结构

```
execute-python/
├── README.md                          # 本文件
├── package.json                       # npm 包配置
├── design/
│   └── Python执行方案对比分析.md        # 完整设计文档（方案对比→头脑风暴→三梯队裁剪→最终蓝图）
├── src/
│   ├── index.ts                       # 扩展入口（~20 行）
│   └── tools/
│       └── execute-python.ts          # 核心工具实现（~300 行）
└── references/
    ├── pi-powershell/
    │   ├── index.ts                   # pi-powershell 扩展入口（参考）
    │   ├── powershell.ts              # pi-powershell 工具实现（参考）
    │   └── package.json               # pi-powershell 包配置（参考）
    └── hermes/
        └── code_execution_tool.py     # Hermes 代码执行工具（参考，~1800 行）
```

## 安装

### 方式一：全局扩展（推荐）

```bash
# 1. 放置到 Pi 全局扩展目录
cp -r src/ ~/.pi/agent/extensions/execute-python/

# 2. 配置 .env（项目根或 ~/.pi/agent/.env）
echo PI_PYTHON_PATH=C:\\path\\to\\python.exe >> .env

# 3. 重启 Pi 或执行 /reload
```

### 方式二：Pi 包安装

```json
// ~/.pi/agent/settings.json
{
  "packages": ["git:github.com/CCCCCCCCCC333/pi-execute-python@main"]
}
```

### 方式三：项目级

```bash
mkdir -p .pi/extensions/execute-python/
cp -r src/ .pi/extensions/execute-python/
```

## 使用

配置后，`execute_python` 工具自动注册。大模型直接调用：

```
execute_python({
  code: "import sys; print(f'Python {sys.version}'); print('中文✅')"
})
```

### 关键约定

| 项目 | 说明 |
|---|---|
| Python 路径 | `.env` 硬编码 `PI_PYTHON_PATH`，不做自动探测 |
| 执行方式 | 坚持落盘，不用 stdin pipe（保留 `__file__` + 物理现场） |
| 代码处理 | 原样透传，不做 dedent（不撕裂多行字符串） |
| 落盘位置 | 项目根目录 `.pi_temp/` 隐藏文件夹 |
| 超时 | 硬编码 60s |
| 脚本保留 | 仅 exitCode===0 && !timedOut 才删除 |

## 设计决策记录

| 决策 | 理由 | 弃用方案 |
|---|---|---|
| Python 路径硬编码 | 多版本共存环境自动探测必翻车 | `where python` 探测链 |
| 落盘执行而非 stdin pipe | 保留 `__file__` + 异常复盘现场 | `python -i` + `stdin.write(code)` |
| 不做 dedent | 会撕裂多行字符串/JSON 模板 | `textwrap.dedent()` |
| `.pi_temp/` 而非 `%TEMP%` | 避开中文用户名路径错误 | 系统临时目录 |
| 完整落盘 .log + 预览返回 | 数据完整，不粗暴截断 | 直接截断 |
| 无 BOM 靠 PYTHONUTF8=1 | Python 3 部分版本 BOM 报 SyntaxError | UTF-8 BOM 头 |

## Token 节省对比

| 场景 | 方案 A (write+bash) | 方案 B (execute_python) | 节省 |
|---|---|---|---|
| 简单 Python（无错误） | ~1450 tokens | ~920 tokens | **36%** |
| 复杂 Python（1 次引号错误重试） | ~1950 tokens | ~920 tokens | **53%** |
| 多次错误重试 | ~3000+ tokens | ~920 tokens | **69%+** |
| 每日 10 次执行 | ~15-20K tokens | ~9K tokens | **~40-50%** |

## License

MIT — 见 [LICENSE](LICENSE) 文件。

## 作者

CCCCCCCCCC333