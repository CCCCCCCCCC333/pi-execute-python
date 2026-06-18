/**
 * execute-python — Pi 扩展入口
 *
 * 为 Pi Agent 注册 execute_python 工具，
 * 在 Windows 环境下安全执行 Python 代码。
 *
 * 设计文档：D:\桌面\Python执行方案对比分析.md
 * 参考：@marcfargas/pi-powershell（spawn + shell:false 模式）
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerExecutePythonTool } from "./tools/execute-python.js";

export default function activate(pi: ExtensionAPI): void {
  registerExecutePythonTool(pi);
}