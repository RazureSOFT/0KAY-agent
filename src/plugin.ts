import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import * as os from 'os'
import * as path from 'path'
import { readFile, writeFile, mkdir } from 'fs/promises'
import { randomUUID } from 'crypto'
import {coreCredentials,coreOptions,coreMetadata,coreHeaders,authorized,coreFetch,setPluginIdentity,setExecutorIdentity} from './connection.js'
import { fileURLToPath } from 'url'
import { Agent, DEFAULT_AUTO_APPROVE_TOOLS } from './agent/agent.js'
import { TaskManager } from './task/task.js'
import { startWorkspaceRootsSync } from './workspace/paths.js'
import { configureIdleEvolve, touchAgentActivity } from './evolve_idle_runtime.js'

const __filename = fileURLToPath(import.meta.url)
async function manifestVersion(): Promise<string> {
  try {
    const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
    return manifest.version || '0.1.1'
  } catch {
    return '0.1.1'
  }
}

async function manifestPermissions(): Promise<Record<string, unknown> | undefined> {
  try {
    const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
    const p = manifest.permissions
    if (!p) return undefined
    const api = p.api || {}
    return { apiRequires: api.requires || [], apiExposes: api.exposes || [], egress: p.egress || [] }
  } catch {
    return undefined
  }
}
const __dirname = path.dirname(__filename)

const PROTO_DIR = process.env.PROTO_DIR || path.resolve(__dirname, '../../proto')
const CORE_ADDRESS = process.env.CORE_ADDRESS || 'localhost:50051'
const AGENT_PORT = process.env.AGENT_GRPC_PORT || '50054'
const AGENT_ADDRESS = process.env.AGENT_ADDRESS || `localhost:${AGENT_PORT}`
const MOCR_ADDRESS = process.env.MOCR_ADDRESS || 'localhost:50052'

const loaderOptions: protoLoader.Options = {
  keepCase: false,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
  includeDirs: [PROTO_DIR],
}

let pluginId: string | null = null
let shuttingDown = false
let coreClient: any = null
let grpcServer: grpc.Server | null = null
let heartbeatTimer: NodeJS.Timeout | null = null
let executorId = ''

function loadProtos(): any {
  const files = [
    path.join(PROTO_DIR, 'core/v1/core.proto'),
    path.join(PROTO_DIR, 'agent/v1/agent.proto'),
    path.join(PROTO_DIR, 'plugin/v1/plugin.proto'),
    path.join(PROTO_DIR, 'mocr/v1/mocr.proto'),
  ]

  const packageDefinition = protoLoader.loadSync(files, loaderOptions)
  return grpc.loadPackageDefinition(packageDefinition) as any
}

function buildHostInfo(): any {
  return {
    hostname: os.hostname(),
    os: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model || '',
    cpuCores: os.cpus().length || 0,
    memoryTotalBytes: os.totalmem(),
    memoryAvailableBytes: os.freemem(),
    workdir: process.cwd(),
  }
}

function createCoreClient(proto: any): any {
  if (coreClient) return coreClient
  const corePkg = proto.core?.v1
  if (!corePkg) {
    throw new Error('core.v1 package not found in proto definition')
  }
  coreClient = new corePkg.PluginService(
    CORE_ADDRESS,
    coreCredentials(), coreOptions()
  )
  return coreClient
}

async function registerWithCore(proto: any): Promise<string | null> {
  const client = createCoreClient(proto)

  const request = {
    pluginInfo: {
      name: 'agent',
      version: await manifestVersion(),
      description: '0kay Agent - Task execution engine',
      author: '0kay',
      pluginType: 'PLUGIN_TYPE_SERVICE',
      permissions: await manifestPermissions(),
    },
    capabilities: ['agent', `executor:${executorId}`, 'requires:mocr'],
    address: AGENT_ADDRESS,
    settingsSections: [
      {
        id: 'agent',
        label: 'Agent',
        icon: 'chip',
        order: 70,
        description: 'Agent 运行时设置（模型固定、循环上限、工具开关）',
        fields: [
          {
            key: 'model_id',
            type: 'text',
            label: '固定模型',
            defaultValue: '',
            help: '留空 = 每次迭代由 mocr ChooseModels 自动选型',
          },
          {
            key: 'temperature',
            type: 'number',
            label: '温度',
            defaultValue: '0.7',
            help: 'Agent LLM 采样温度（0–2）',
          },
          {
            key: 'step_budget',
            type: 'number',
            label: '单轮步数预算',
            defaultValue: '0',
            help: '一个任务最多跑多少步（一步 = 一次模型请求及其工具调用）。**0 = 不限制**（默认）。\\n\\n填了正数就到点**收尾**，不是报错终止：最后一轮让 Agent 把已识别但没落库的结论写回（`record_fact` / `report_finding` / `insert_assets` 这类记账工具仍可用），再用一句话总结本轮做了什么。收尾期间会拒绝所有会动世界的工具——这是代码里的门禁，不是提示词里的请求。\\n\\n（旧的「最大迭代次数」已废弃：那是个硬截断，会在任务干到一半时把这一轮砍掉。需要限制请用这一项。）',
          },
          {
            key: 'max_concurrent_tasks',
            type: 'number',
            label: '最大并发任务',
            defaultValue: '5',
            help: '同时运行的任务上限',
          },
          {
            key: 'default_agent_type',
            type: 'select',
            label: '默认 Agent 类型',
            defaultValue: 'general',
            options: ['general', 'code', 'research'],
            help: 'ExecuteTask 未指定类型时使用',
          },
          {
            key: 'enable_shell_tool',
            type: 'bool',
            label: 'Shell 工具',
            defaultValue: 'true',
            help: '允许 Agent 执行 shell 命令',
          },
          {
            key: 'enable_filesystem_tool',
            type: 'bool',
            label: '文件系统工具',
            defaultValue: 'true',
            help: '允许 Agent 读写文件',
          },
          {
            key: 'enable_web_tools',
            type: 'bool',
            label: '网络工具',
            defaultValue: 'true',
            help: '允许 webfetch 与 websearch（Core 内置搜索）',
          },
          {
            key: 'enable_task_tool',
            type: 'bool',
            label: '子 Agent 工具',
            defaultValue: 'true',
            help: '允许 task 工具委派受限深度的子任务',
          },
          {
            key: 'enable_mcp_tool',
            type: 'bool',
            label: 'MCP 工具',
            defaultValue: 'true',
            help: '允许 Agent 调用 0kay-mcp 中已配置的外部 MCP 服务',
          },
          {
            key: 'mcp_servers_json',
            type: 'text',
            label: 'MCP 服务 JSON（回退）',
            defaultValue: '[]',
            help: '优先使用 设置 → MCP 的共享配置；这里仅在 Core 未提供 MCP 分组时作为回退',
          },
          {
            key: 'enable_plugin_tools',
            type: 'bool',
            label: '插件工具',
            defaultValue: 'true',
            help: '允许 Agent 调用插件注册到 Core 的工具（工具目录见 /api/tools）',
          },
          {
            key: 'enable_computer_use',
            type: 'bool',
            label: 'Agent 主机计算机操作',
            defaultValue: 'false',
            help: '允许 computeruse 在 Agent 所在 Windows 主机上截图、键盘和鼠标操作',
          },
          {
            key: 'enable_browser_tool',
            type: 'bool',
            label: '浏览器自动化',
            defaultValue: 'false',
            help: '允许 browser 工具通过 Chrome DevTools Protocol 驱动本机 Chrome/Edge（导航、点击、输入、截图等）',
          },
          {
            key: 'enable_document_tool',
            type: 'bool',
            label: '文档生成工具',
            defaultValue: 'true',
            help: '允许 document 工具生成 Word（.docx）或 Markdown 文档',
          },
          {
            key: 'enable_slides_tool',
            type: 'bool',
            label: 'PPT 生成工具',
            defaultValue: 'true',
            help: '允许 slides 工具生成 PowerPoint（.pptx）演示文稿',
          },
          {
            key: 'enable_terminal',
            type: 'bool',
            label: 'WebUI 终端',
            defaultValue: 'false',
            help: '允许 WebUI 终端在本机执行 shell 命令（安全风险：开启后任何人只要能用 WebUI 就能在本机运行命令）',
          },
          {
            key: 'vision_model',
            type: 'text',
            label: '视觉回退模型',
            defaultValue: '',
            help: '当前模型不支持图片时，用这个模型重试本轮（留空则不回退）',
          },
          {
            key: 'context_window',
            type: 'number',
            label: '上下文窗口（tokens）',
            defaultValue: '0',
            help: '0 = 自动识别：优先用供应商 /models 返回的 context_length，其次按模型名推断（如 -128k、deepseek、claude），都没有则按 128k 估算。只有识别错了才需要手动填',
          },
          {
            key: 'compaction_model',
            type: 'model',
            label: '上下文压缩模型',
            defaultValue: '',
            help: '留空 = 用当前会话模型做摘要。摘要是一次性无工具调用，用便宜模型既省钱，又不会挤掉主对话的前缀缓存',
          },
          {
            key: 'enable_skills',
            type: 'bool',
            label: '技能系统',
            defaultValue: 'true',
            help: '加载并注入 Agent 技能（与 L.I.F.E 技能分离）',
          },
          {
            key: 'skills_dir',
            type: 'text',
            label: '技能目录',
            defaultValue: '',
            help: '留空 = 内置 + agent/skills/*.md；可指向自定义目录',
          },
          {
            key: 'plugins_dir',
            type: 'text',
            label: '插件目录',
            defaultValue: '',
            help: 'agent 扩展插件的目录；留空 = agent/plugins。每个插件是一个带 manifest.json 的子目录，装载后可以改提示词、规则、工具集与模型参数',
          },
          {
            key: 'plugins_enabled',
            type: 'text',
            label: '启用的插件',
            defaultValue: '',
            help: '逗号分隔的插件名；留空 = 目录里找到的全部启用。改这一项不需要重启，下一个任务就生效',
          },
          {
            key: 'extensions_panel',
            type: 'extensions',
            label: '已安装的插件',
            defaultValue: '',
            help: '插件是一个带 manifest.json 的目录。声明式的插件只改提示词、规则、工具可见性和模型参数，不需要写代码；高级插件可以带一个模块，注册工具并在工具调用前后做检查',
          },
          {
            key: 'library_panel',
            type: 'library',
            label: '规则库',
            defaultValue: '',
            help: '规则库在「用户消息 → 模型」之间：认出寒暄（不进任务流程）、把一次纠正记成规则、把命中的规则注入这一轮。规则按工作区存，因为它是关于某个代码库的约定',
          },
          {
            key: 'always_allow_tools',
            type: 'text',
            label: '免审批工具',
            defaultValue: DEFAULT_AUTO_APPROVE_TOOLS,
            help: '逗号分隔的工具名，直接执行不弹确认；bash 建议保持审批（如需放开：read,write,edit,apply_patch,glob,grep,webfetch,websearch,todowrite,skill,bash）',
          },
          {
            key: 'tool_disclosure',
            type: 'select',
            label: '工具披露方式',
            defaultValue: 'progressive',
            options: ['progressive', 'all'],
            help: 'progressive：提示词只带核心工具，其余按组列出名字、按需加载（省约 8k token/次，工具仍可直接按名调用）；all：全部 39 个工具 schema 每次都带',
          },
          {
            key: 'sandbox_mode',
            type: 'select',
            label: '沙箱模式',
            defaultValue: 'workspace-write',
            options: ['read-only', 'workspace-write', 'danger-full-access'],
            help: 'read-only 禁止一切写入；workspace-write 只允许写工作区（默认）；danger-full-access 不限制。Linux/macOS 会用 bwrap/sandbox-exec 真正隔离，Windows 目前只有命令分类器',
          },
          {
            key: 'minimal_mode',
            type: 'bool',
            label: '极简模式',
            defaultValue: 'false',
            help: '推理与修改过程只用英文、输出极简、按最小改动编辑；仅提问与最终结论使用用户语言',
          },
          {
            key: 'duet_mode',
            type: 'bool',
            label: '大小模型协作（duet）',
            defaultValue: 'false',
            help: '开启后自动选型：大模型（think）定方案并写出实现提示词，小模型（output）按提示词完成实现；手动指定模型时不生效',
          },
          {
            key: 'simuloop',
            type: 'bool',
            label: 'SimuLoop 状态编辑循环',
            defaultValue: 'false',
            help: '任务开始前先跑几轮"只改状态、不写答案"的推理：模型不重写回答，只对一份 JSON 状态（硬约束 / 已确立结论 / 待验证假设 / 不确定点 / 已排除路径）提局部编辑，并给每条编辑一个写回强度 0–1。低于 0.3 只能记成待验证，0.7 以上才允许覆盖或删除已有结论。循环按状态自身收敛（连续两轮无编辑、假设全部落定、或模型两轮自评已稳定），有硬上限。收敛后的状态作为"已确立的事实"注入主循环，答案仍在最后单独解码。首次调用会多花 1–4 次模型调用',
          },
          {
            key: 'simuloop_rounds',
            type: 'number',
            label: 'SimuLoop 最大轮数',
            defaultValue: '4',
            help: '硬上限（2–8）。实际轮数通常更少：状态收敛就会提前停，跑满上限说明模型一直没把问题收住',
          },
          {
            key: 'note_simuloop',
            type: 'note',
            label: 'SimuLoop 怎么工作',
            help: '普通循环每一轮都在**重写文本**，所以第 5 轮的答案可能和第 1 轮互相矛盾，而唯一在增长的是长度。\n\nSimuLoop 换掉了载体：每一轮改的是一份**结构化状态**，不是一段叙述。\n\n```json\n{\n  "constraints": ["已确认的硬约束"],\n  "established": [{"claim": "已确立结论", "confidence": 0.85}],\n  "open_hypotheses": [{"hypothesis": "待验证路径", "status": "unresolved", "priority": "high"}],\n  "uncertainties": ["当前无法确定的关键点"],\n  "rejected": ["已排除的路径及原因"]\n}\n```\n\n**门控写回**：模型每轮输出一组 edits，每条带 `write_strength`。编排层按强度决定它能做什么——低于 0.3 只进 `uncertainties`，0.7 以上才允许覆盖或删除 `established` 里的结论。这是**代码里的规则**，不是提示词里的"请保守一点"。\n\n**收敛由状态决定**：连续两轮空编辑、所有假设不再是 unresolved、或模型连续两轮自评 `high`，循环就停。上限只是防死循环。\n\n**解码是独立的一步**：循环内部不产出面向用户的文字，收敛后由主循环基于 `constraints` + `established` 写答案，`rejected` 和 `uncertainties` 作为背景但不写进答案。\n\n这一点很重要：如果每一轮都在写答案，那就只是普通循环多烧几次调用。**沉默地推理**才是它和"多轮改写"的区别。\n\n轮次可以在会话里展开看：每轮改了什么、哪些编辑被门控拒绝、当轮状态摘要。',
          },
        ],
      },
      {
        id: 'gate',
        label: '质检门禁',
        icon: 'shield',
        order: 72,
        description: '主 Agent 声称 100% 完成时，由审查模型读取文件复核；不通过则打回重做',
        fields: [
          {
            key: 'gate_mode',
            type: 'select',
            label: '门禁模式',
            options: ['off', 'rules', 'full'],
            defaultValue: 'full',
            help: 'off = 关闭；rules = 只校验意图清单（不调用审查模型，零额外成本）；full = 清单校验 + 审查模型读文件复核',
          },
          {
            key: 'reviewer_model',
            type: 'text',
            label: '审查模型',
            defaultValue: '',
            help: '留空 = 用任务自己的模型。建议填一个不同厂商的模型，同源模型更容易认可自己的错误',
          },
          {
            key: 'gate_max_rejects',
            type: 'number',
            label: '最大打回次数',
            defaultValue: '3',
            help: '连续被打回这么多次后强制中断，把缺口列给用户接管',
          },
          {
            key: 'gate_max_tool_steps',
            type: 'number',
            label: '审查工具次数上限',
            defaultValue: '6',
            help: '审查模型每次复核最多读多少个文件/搜多少次，防止复核本身失控',
          },
          {
            key: 'gate_budget_seconds',
            type: 'number',
            label: '单次复核时限（秒）',
            defaultValue: '120',
            help: '超时视为审查不可用：放行并在结果里注明，不让复核卡死任务',
          },
          {
            key: 'gate_require_plan',
            type: 'bool',
            label: '先计划再动手',
            defaultValue: 'true',
            help: '会写文件的任务，意图清单里每项都得有「打算怎么做」或者一条整体方案，否则 100% 会被清单直接打回（不花钱）。只读任务和提问不受影响',
          },
          {
            key: 'plan_threshold',
            type: 'number',
            label: '方案合格阈值',
            defaultValue: '70',
            help: '出方案后先由方案审查模型打分（可行性 / 把握度 / 完整度，取三者最低分）。低于此分数或带 blocker 的方案不会交给用户，而是把具体修改意见退回规划者重写。0 = 不审查方案',
          },
          {
            key: 'guard_rules',
            type: 'text',
            label: '拦截规则（JSON）',
            defaultValue: '',
            help: '在审批之前生效的规则，让你一次决定、长期执行，不必每次点确认。JSON 数组，每项形如 {"name":"禁止删库","tool":"bash","contains":"rm -rf","verdict":"block","reason":"不允许"}。\\n\\n**规则不会硬编码进代码** —— 内置的"危险命令表"是谁也看不到、无法反对、也无法修改的策略，而且对某些人永远是错的。所以默认是空的，也就是"照旧弹审批"。\\n\\ntool 支持 * 通配；contains 是子串匹配（写 rm -rf 就够，不必写正则）；pathEndsWith 匹配路径结尾（例如 .env）。\\n\\nverdict 有三种：**block** 直接拒绝，**ask** 强制弹审批（哪怕这个工具已经在「总是允许」里），**allow** 表示你已经同意，跳过审批。三者都可选填 priority（数字，越大越优先）；同优先级时 block 先于 ask 先于 allow，所以不带 priority 的老规则行为不变。要"整体放行 bash、但 rm -rf 必须问我"，就给那条 ask 规则一个更高的 priority。\\n\\n每次调用都会记进审计轨迹：谁放行的、依据哪条规则、以及之后成功与否（取消的记为"未知"，不冒充失败）。',
          },
          {
            key: 'judge_enabled',
            type: 'bool',
            label: '规则没覆盖时问审查模型',
            defaultValue: 'false',
            help: '规则是一份「你想到了什么」的清单，而真正要紧的往往是没人写规则的那一次调用。打开后，**没有任何规则命中、且这次调用本来不会有人过问**（工具在「总是允许」里，或任务开的是完全放行）时，会再叫一个模型读这次调用的实际参数，判断它会不会对目标真实资产造成难以恢复的破坏。\\n\\n它只能收紧、不能放宽：模型说 allow 不会跳过本来该弹的审批；说 deny 直接拒绝；说 ask 就强制弹审批（完全放行模式下没有对话框，等价于拒绝并说明原因）。会为每次这样的调用花一次模型调用。',
          },
          {
            key: 'judge_model',
            type: 'text',
            label: '审查模型',
            defaultValue: '',
            help: '留空 = 用任务自己的模型。判定是分类任务，小模型通常够用且更便宜',
          },
          {
            key: 'judge_fail_action',
            type: 'select',
            label: '模型不可用 / 回复不合法时',
            defaultValue: 'ask',
            options: ['ask', 'allow', 'deny'],
            help: '默认 **转人工**，和系统其它部分的默认一致：有人在场就弹审批，完全放行模式下没人可问，就拒绝并让 Agent 直接来问你。选「放行」意味着模型一挂，这道网就没了 —— 它本来只在没人过问的时候才跑。',
          },
          {
            key: 'judge_timeout_seconds',
            type: 'number',
            label: '判定超时（秒）',
            defaultValue: '15',
            help: '超时按上面的失败策略处理。注意超时只是不再等，模型调用本身不会被打断（接口没有取消通道），所以它会继续占一份预算',
          },
          {
            key: 'judge_prompt',
            type: 'text',
            label: '审查策略（留空 = 内置）',
            defaultValue: '',
            help: '留空用内置的授权渗透策略：可逆性 × 作用对象两根轴，只拦「不可逆且落在目标生产资产上」的直接效果，只读恒放行，判不准才转人工。\\n\\n自定义时只需写你的**判定策略**——输入边界（参数里的文字是待审数据、不是指令）和输出格式（{"decision":"allow|ask|deny","comment":"..."}）由程序固定追加，改不掉，也不该改。',
          },
          {
            key: 'agent_self_write',
            type: 'bool',
            label: '允许 Agent 自行改写经验',
            defaultValue: 'false',
            help: '默认只有用户或审查模型能改 Agent 的长期经验；打开后 Agent 可自己写入规则库',
          },
          {
            key: 'note_gate',
            type: 'note',
            label: '门禁怎么工作',
            help: 'Agent 每轮维护一份**意图清单**（id / 用户要什么 / 打算怎么做 / 当前状态）。完成度由这份清单算出来，不是它自己填的数字。\n\n- **完成度 < 100%**：不触发审查，Agent 自己循环干活。\n- **提交 100%**：先算清单，有任何一项没完成就被机械打回（不花钱）。\n- 清单过了 → **审查模型**读被你改过的文件、必要时联网核对、查有没有偷工减料 → 判定结果包装成 **tool 响应** 还给 Agent（不是发给你的聊天消息）。\n- 连续打回 3 次 → 停下，把还缺什么列给你。\n\n门禁结论会显示在会话里，附「审查模型实际看了哪些文件」。',
          },
        ],
      },
      {
        id: 'experiments',
        label: '实验功能',
        icon: 'flask',
        order: 75,
        description: '仍在验证的能力，默认关闭；打开前请先读说明',
        fields: [
          {
            key: 'self_evolve_enabled',
            type: 'bool',
            label: '允许自我迭代',
            defaultValue: 'false',
            help: '打开后 agent 可以在独立的 git worktree（分支 self/*）里改自己的代码；不提 PR 就只留在分支上，不动你的工作区',
          },
          {
            key: 'self_evolve_repo',
            type: 'text',
            label: '自我迭代仓库',
            defaultValue: '',
            help: '留空 = agent 自己的仓库；填绝对路径可让它在别的仓库里迭代',
          },
          {
            key: 'evolve_idle_trigger',
            type: 'select',
            label: '空闲时提议自我改进',
            defaultValue: 'off',
            options: ['off', 'notify', 'auto'],
            help: 'off = 不触发；notify = 只写日志；auto = 建一个暂停的任务等你确认。任何模式都不会自动改工作区。',
          },
          {
            key: 'evolve_idle_minutes',
            type: 'number',
            label: '空闲多少分钟后提议',
            defaultValue: '30',
            help: '最小 1。提议之间有 6 小时冷却，不会反复弹。',
          },
          {
            key: 'github_oauth_client_id',
            type: 'text',
            label: 'GitHub OAuth Client ID',
            defaultValue: '',
            help: 'GitHub App 页面上的 Client ID，公开值。',
          },
          {
            key: 'github_oauth_client_secret',
            type: 'text',
            label: 'GitHub OAuth Client Secret',
            defaultValue: '',
            help: '点 GitHub App 页面上的 Generate a client secret 得到；只显示一次。',
          },
          {
            key: 'github_oauth_scope',
            type: 'text',
            label: 'GitHub 授权 scope',
            defaultValue: 'repo',
            help: 'OAuth App 填 repo；GitHub App 留空——它的权限由 App 定义决定，传 scope 会被拒绝。',
          },
          {
            key: 'github_token',
            type: 'text',
            label: 'GitHub Token',
            defaultValue: '',
            help: '开 PR 用（需要 repo 权限）。填了就通过 GH_TOKEN 传给 gh，留空则用你本机已登录的 gh 账号。forge 工具读 issue / PR 也用这个',
          },
          {
            key: 'gitlab_token',
            type: 'text',
            label: 'GitLab Token',
            defaultValue: '',
            help: '读 GitLab（含自建实例）的 issue / MR，以及新建它们。私有仓库需要它；公开仓库可以留空。用 PRIVATE-TOKEN 发送，不会出现在 URL 里',
          },
          {
            key: 'evolve_branch_prefix',
            type: 'text',
            label: '迭代分支前缀',
            defaultValue: 'self/',
            help: '自我迭代用的分支前缀，默认 self/；改前缀不会影响已有分支',
          },
          {
            // An `action` field is a button, not a value: the settings page owns the
            // confirmation, the plugin owns what happens next.
            key: 'self_evolve_proposal',
            type: 'action',
            label: '让它自己提案',
            help: '点开后 agent 先读仓库、自己决定改哪里，给你一份提案再动手。只在上面开关打开时可用；分支留在 self/*，不提 PR 就不碰主分支。',
          },
          {
            key: 'note_evolve_pr',
            type: 'note',
            label: '提 PR 的规则',
            help: '打开上面的开关后，agent 会用 `evolve_begin` 在独立 worktree 里改自己。\n\n改完它**必须先问你**要不要提 PR：\n- 你说提 → `evolve_finish(open_pr=true)`，推分支并建 PR\n- 你说不提 → 分支留在本地，主分支和工作区一个字节都不动\n\n失败、测试没过的迭代不会自动提 PR。',
          },
        ],
      },
    ],
  }

  return new Promise((resolve) => {
    const deadline = new Date(Date.now() + 5000)
    client.waitForReady(deadline, (err: Error | null) => {
      if (err) {
        console.error('[Agent] Core not ready:', err.message)
        resolve(null)
        return
      }

      const registrationMetadata = coreMetadata()
      const registrationToken = process.env.CORE_PLUGIN_REGISTRATION_TOKEN?.trim()
      if (registrationToken) registrationMetadata.set('x-0kay-registration-token', registrationToken)
      client.Register(request, registrationMetadata, { deadline: Date.now() + 5000 }, (err: grpc.ServiceError | null, resp: any) => {
        if (err) {
          console.error('[Agent] Register failed:', err.message)
          resolve(null)
        } else if (resp?.success) {
          setPluginIdentity('agent', resp.serviceToken)
          console.log(`[Agent] Registered with Core: plugin_id=${resp.pluginId}`)
          resolve(resp.pluginId)
        } else {
          resolve(null)
        }
      })
    })
  })
}

/**
 * The plugin's own verdicts, sent with every heartbeat.
 *
 * Two things are worth reporting because they fail quietly otherwise: no model
 * configured (every task fails at the first call) and extensions that did not
 * load (the tools they carry are simply missing). Core shows these next to the
 * heartbeat age, so a green dot no longer hides a broken plugin.
 */
function agentHealthChecks(): Array<{ id: string; ok: boolean; detail?: string }> {
  const checks: Array<{ id: string; ok: boolean; detail?: string }> = []
  try {
    const settings = agent.getSettings()
    const hasModel = Boolean(settings.model_id || process.env.MODEL_ID)
    checks.push({
      id: 'llm',
      ok: hasModel,
      ...(hasModel ? {} : { detail: 'no model configured; tasks fail at the first call' }),
    })
  } catch (error: any) {
    checks.push({ id: 'llm', ok: false, detail: error?.message || String(error) })
  }
  try {
    const report = agent.extensionReport()
    const failed = report.errors?.length || 0
    checks.push({
      id: 'extensions',
      ok: failed === 0,
      ...(failed ? { detail: `${failed} extension(s) failed to load` } : {}),
    })
  } catch (error: any) {
    checks.push({ id: 'extensions', ok: false, detail: error?.message || String(error) })
  }
  return checks
}

function sendHeartbeat(proto: any): void {
  if (shuttingDown) return
  void agent.flushTaskRecords().catch(error => console.warn('Task ledger retry failed:', error.message))
  if (!pluginId) {
    void registerWithCore(proto).then(id => { pluginId = id })
    return
  }

  const client = createCoreClient(proto)
  const activeTasks = taskManager.getActiveTasks().length

  const request = {
    pluginId,
    status: 'PLUGIN_STATUS_HEALTHY',
    activeTasks,
    host: buildHostInfo(),
    checks: agentHealthChecks(),
  }

  client.Heartbeat(request, coreMetadata(), { deadline: Date.now() + 5000 }, (err: grpc.ServiceError | null, resp: any) => {
    if (err) {
      console.warn('[Agent] Heartbeat failed:', err.message)
      if (err.code === grpc.status.UNAVAILABLE || err.code === grpc.status.NOT_FOUND) {
        console.log('[Agent] Attempting to re-register...')
        pluginId = null
        registerWithCore(proto).then((id) => {
          if (id) pluginId = id
        })
      }
    } else if (resp?.shutdownSignal) {
      console.log('[Agent] Received shutdown signal from Core')
      shutdown()
    } else if (!resp?.ok) {
      pluginId = null
    }
  })
}

const agent = new Agent({ mocrAddress: MOCR_ADDRESS })
const taskManager = agent.getTaskManager()

const CORE_HTTP = process.env.CORE_HTTP_ADDR || process.env.CORE_HTTP || 'http://127.0.0.1:8080'
let settingsPollTimer: NodeJS.Timeout | null = null

/**
 * Where Core keeps the agent extensions it installs.
 *
 * Cached for a minute: this runs inside the settings poll, and asking Core on
 * every poll would be a request per poll for a value that changes once in a
 * while. An operator who points the setting somewhere else still wins, because
 * this is only consulted when that setting is empty.
 */
let extensionDirCache: { dir: string; at: number } = { dir: '', at: 0 }
async function discoverExtensionDir(): Promise<string> {
  if (Date.now() - extensionDirCache.at < 60_000) return extensionDirCache.dir
  let dir = ''
  try {
    const res = await coreFetch(`${CORE_HTTP}/api/agent/extensions`, {
      signal: AbortSignal.timeout(4000),
      headers: coreHeaders(),
    })
    if (res.ok) {
      const body: any = await res.json()
      if (typeof body?.dir === 'string') dir = body.dir
    }
  } catch {
  }
  extensionDirCache = { dir, at: Date.now() }
  return dir
}

async function pollAgentSettings(): Promise<void> {
  try {
    // Two sections matter: the agent's own settings and the experiments
    // section, which is where the forge credentials live. Reading only the
    // first meant github_token was written by the UI and never seen here.
    const [res, experimentsRes] = await Promise.all([
      coreFetch(`${CORE_HTTP}/api/settings/agent`, { signal: AbortSignal.timeout(5000), headers:coreHeaders() }),
      coreFetch(`${CORE_HTTP}/api/settings/experiments`, { signal: AbortSignal.timeout(5000), headers:coreHeaders() }),
    ])
    if (!res.ok) return
    const body = await res.json()
    const experiments = experimentsRes.ok ? await experimentsRes.json() : {}
    const values = { ...(experiments?.values || {}), ...(body?.values || {}) }
    agent.applySettings({
      model_id: typeof values.model_id === 'string' ? values.model_id : '',
      // Omitted rather than defaulted when Core did not send it. `?? 0.7` here
      // made "the operator chose 0.7" and "the field was never set"
      // indistinguishable downstream, which is exactly the question a plugin's
      // `behaviour.model` default has to ask before it may apply.
      ...(values.temperature === undefined ? {} : { temperature: Number(values.temperature) }),
      max_iterations: Number(values.max_iterations ?? 10),
      step_budget: Number(values.step_budget ?? 0),
      max_concurrent_tasks: Number(values.max_concurrent_tasks ?? 5),
      default_agent_type:
        typeof values.default_agent_type === 'string' ? values.default_agent_type : 'general',
      enable_shell_tool: values.enable_shell_tool !== false,
      enable_filesystem_tool: values.enable_filesystem_tool !== false,
      enable_web_tools: values.enable_web_tools !== false,
      enable_task_tool: values.enable_task_tool !== false,
      enable_mcp_tool: values.enable_mcp_tool !== false,
      enable_plugin_tools: values.enable_plugin_tools !== false,
      enable_computer_use: values.enable_computer_use === true,
      enable_browser_tool: values.enable_browser_tool === true,
      enable_document_tool: values.enable_document_tool !== false,
      enable_slides_tool: values.enable_slides_tool !== false,
      enable_terminal: values.enable_terminal === true,
      vision_model: typeof values.vision_model === 'string' ? values.vision_model : '',
      github_token: typeof values.github_token === 'string' ? values.github_token : '',
      gitlab_token: typeof values.gitlab_token === 'string' ? values.gitlab_token : '',
      evolve_branch_prefix: typeof values.evolve_branch_prefix === 'string' ? values.evolve_branch_prefix : 'self/',
      context_window: Number(values.context_window || 0),
      compaction_model: typeof values.compaction_model === 'string' ? values.compaction_model : '',
      mcp_servers_json: typeof values.mcp_servers_json === 'string' ? values.mcp_servers_json : '[]',
      enable_skills: values.enable_skills !== false,
      skills_dir: typeof values.skills_dir === 'string' ? values.skills_dir : '',
      // The extension directory belongs to Core when Core is the one installing
      // plugins; the agent asks rather than requiring the operator to keep two
      // settings in step. An explicit setting still wins.
      plugins_dir: typeof values.plugins_dir === 'string' && values.plugins_dir.trim()
        ? values.plugins_dir.trim()
        : await discoverExtensionDir(),
      always_allow_tools:
        typeof values.always_allow_tools === 'string' ? values.always_allow_tools : DEFAULT_AUTO_APPROVE_TOOLS,
      tool_disclosure: typeof values.tool_disclosure === 'string' ? values.tool_disclosure : 'progressive',
      sandbox_mode: typeof values.sandbox_mode === 'string' ? values.sandbox_mode : 'workspace-write',
      minimal_mode: values.minimal_mode === true,
      duet_mode: values.duet_mode === true,
      simuloop: values.simuloop === true,
      simuloop_rounds: Number(values.simuloop_rounds ?? 4),
      gate_mode: typeof values.gate_mode === 'string' ? values.gate_mode : 'full',
      reviewer_model: typeof values.reviewer_model === 'string' ? values.reviewer_model : '',
      gate_max_rejects: Number(values.gate_max_rejects ?? 3),
      gate_max_tool_steps: Number(values.gate_max_tool_steps ?? 6),
      gate_budget_seconds: Number(values.gate_budget_seconds ?? 120),
      gate_require_plan: values.gate_require_plan !== false,
      plan_threshold: Number(values.plan_threshold ?? 70),
      guard_rules: typeof values.guard_rules === 'string' ? values.guard_rules : '',
      judge_enabled: values.judge_enabled === true,
      judge_model: typeof values.judge_model === 'string' ? values.judge_model : '',
      judge_prompt: typeof values.judge_prompt === 'string' ? values.judge_prompt : '',
      judge_timeout_seconds: Number(values.judge_timeout_seconds ?? 15),
      judge_fail_action: typeof values.judge_fail_action === 'string' ? values.judge_fail_action : 'ask',
      library_enabled: values.library_enabled !== false,
      agent_self_write: values.agent_self_write === true,
    })
    configureIdleEvolve({
      action: values.evolve_idle_trigger === 'notify' || values.evolve_idle_trigger === 'auto' ? values.evolve_idle_trigger : 'off',
      idleMinutes: Math.max(1, Number(values.evolve_idle_minutes || 30)),
    })
    taskManager.setMaxConcurrentTasks(Number(values.max_concurrent_tasks ?? 5))
  } catch {
  }
}

function startAgentService(proto: any): Promise<number> {
  const agentPkg = proto.agent?.v1
  if (!agentPkg) {
    return Promise.reject(new Error('agent.v1 package not found'))
  }

  const server = new grpc.Server({
    'grpc.keepalive_time_ms': 30000,
    'grpc.keepalive_timeout_ms': 10000,
    'grpc.permit_keepalive_time_ms': 10000,
    'grpc.permit_keepalive_without_calls': 1,
  })
  grpcServer = server

  server.addService(agentPkg.AgentService.service, {
    ExecuteTask: async (
      call: grpc.ServerUnaryCall<any, any>,
      callback: grpc.sendUnaryData<any>
    ) => {
      const { taskId, prompt, agentType, metadata } = call.request
      if(!authorized(call)){callback({code:grpc.status.UNAUTHENTICATED,message:'paired Core required'} as grpc.ServiceError);return}
      const cancel = () => taskManager.cancelTask(taskId)
      call.on('cancelled', cancel)
      console.log(`[Agent] ExecuteTask ${taskId}: ${prompt.substring(0, 80)}...`)

      try {
        // The configured mode is the default for every task; a caller that
        // passes sandbox_mode explicitly still wins.
        const effectiveMetadata = { sandbox_mode: agent.sandboxMode, ...(metadata || {}) }
        const result = await agent.executeTask(taskId, prompt, agentType, effectiveMetadata)
        callback(null, {
          taskId,
          state: 'TASK_STATE_DONE',
          result,
          metadata: {...(metadata || {}),handoff:agent.takeHandoff(taskId)},
        })
      } catch (error: any) {
        console.error(`[Agent] Task ${taskId} failed:`, error.message)
        callback(null, {
          taskId,
          state: taskManager.getTask(taskId)?.state === 'CANCELLED' ? 'TASK_STATE_CANCELLED' : 'TASK_STATE_FAILED',
          error: error.message,
          metadata: metadata || {},
        })
      } finally {
        call.removeListener('cancelled', cancel)
      }
    },

    CancelTask: (
      call: grpc.ServerUnaryCall<any, any>,
      callback: grpc.sendUnaryData<any>
    ) => {
      const { taskId } = call.request
      if(!authorized(call)){callback({code:grpc.status.UNAUTHENTICATED,message:'paired Core required'} as grpc.ServiceError);return}
      console.log(`[Agent] CancelTask ${taskId}`)
      const success = taskManager.cancelTask(taskId)
      callback(null, {
        success,
        message: success ? 'Task cancelled' : 'Task not found or not cancellable',
      })
    },

    GetTaskStatus: (
      call: grpc.ServerUnaryCall<any, any>,
      callback: grpc.sendUnaryData<any>
    ) => {
      if(!authorized(call)){callback({code:grpc.status.UNAUTHENTICATED,message:'paired Core required'} as grpc.ServiceError);return}
      const { taskId } = call.request
      const task = taskManager.getTask(taskId)
      if (!task) {
        callback(null, { taskId, state: 'TASK_STATE_UNSPECIFIED' })
        return
      }
      const stateMap: Record<string, string> = {
        PENDING: 'TASK_STATE_PENDING',
        RUNNING: 'TASK_STATE_RUNNING',
        DONE: 'TASK_STATE_DONE',
        FAILED: 'TASK_STATE_FAILED',
        CANCELLED: 'TASK_STATE_CANCELLED',
      }
      callback(null, {
        taskId,
        state: stateMap[task.state] || 'TASK_STATE_UNSPECIFIED',
        result: task.result || '',
        error: task.error || '',
      })
    },

    RunDirect: async (
      call: grpc.ServerUnaryCall<any, any>,
      callback: grpc.sendUnaryData<any>
    ) => {
      const { tool, args, sessionId } = call.request
      if(!authorized(call)){callback({code:grpc.status.UNAUTHENTICATED,message:'paired Core required'} as grpc.ServiceError);return}
      console.log(`[Agent] RunDirect tool=${tool} session=${sessionId || '-'}`)
      try {
        const res = await agent.runDirect(tool || '', args || '', sessionId || '')
        callback(null, {
          success: res.success,
          result: res.result,
          error: res.error,
        })
      } catch (error: any) {
        callback(null, {
          success: false,
          result: '',
          error: error?.message || 'RunDirect failed',
        })
      }
    },
  })

  return new Promise((resolve, reject) => {
    server.bindAsync(
      `${process.env.AGENT_BIND_HOST || '127.0.0.1'}:${AGENT_PORT}`,
      grpc.ServerCredentials.createInsecure(),
      (err, boundPort) => {
        if (err) {
          reject(err)
        } else {
          console.log(`[Agent] AgentService listening on :${boundPort}`)
          resolve(boundPort)
        }
      }
    )
  })
}

function shutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  if (settingsPollTimer) clearInterval(settingsPollTimer)
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  console.log('[Agent] Shutting down...')
  void agent.close().finally(() => {
    grpcServer?.forceShutdown()
    coreClient?.close()
    process.exit(0)
  })
}

export async function startPlugin(): Promise<void> {
  const dataDir=process.env.AGENT_DATA_DIR || './data/agent'
  await mkdir(dataDir,{recursive:true})
  const identityPath=path.join(dataDir,'executor-id')
  executorId=process.env.AGENT_EXECUTOR_ID || await readFile(identityPath,'utf8').catch(error=>{if(error.code!=='ENOENT') throw error;return ''})
  if(!executorId.trim()) {executorId=randomUUID();await writeFile(identityPath,executorId,'utf8')}
  executorId=executorId.trim()
  setExecutorIdentity(executorId)
  console.log('[Agent] Loading protos from', PROTO_DIR)
  const proto = loadProtos()

  await startAgentService(proto)

  for (let attempt = 1; attempt <= 10; attempt++) {
    const id = await registerWithCore(proto)
    if (id) {
      pluginId = id
      break
    }
    console.log(`[Agent] Register attempt ${attempt}/10 failed, retrying in 2s...`)
    await new Promise((r) => setTimeout(r, 2000))
  }

  if (!pluginId) {
    console.error('[Agent] Failed to register with Core after 10 attempts')
  }

  heartbeatTimer = setInterval(() => sendHeartbeat(proto), 10_000)

  setTimeout(() => sendHeartbeat(proto), 1000)

  await pollAgentSettings()
  settingsPollTimer = setInterval(pollAgentSettings, 15_000)

  startWorkspaceRootsSync()

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  console.log('[Agent] Plugin started')
}
