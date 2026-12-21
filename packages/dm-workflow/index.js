import { defineTool } from '@deepseek-ai/dsh-tools';
import { getStatus, initProject, submitStage } from './engine.js';

export * from './engine.js';

export const name = 'dm-workflow';
export const inject = ['tools'];

const jsonOutput = {
  schema: { type: 'json' },
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  },
};

const workspaceParameter = {
  type: 'json',
  description: '工作区目录；省略时使用当前服务进程工作目录，可传绝对路径。非法值会返回 INVALID_WORKSPACE 结构化错误。',
};

const tools = [
  defineTool({
    name: 'dm_init_project',
    host: 'independent',
    description: '【数据挖掘流程】在 workspace/.dm-workflow/state.json 初始化六阶段状态机（goal→eda→preparation→modeling→evaluation→delivery）。不覆盖已有项目，不支持 reset；重复调用返回 ALREADY_INITIALIZED。',
    parameters: {
      workspace: workspaceParameter,
      title: {
        type: 'json',
        description: '可选项目标题，非空字符串（最多 200 字符）；省略时使用默认标题。',
      },
    },
    output: jsonOutput,
    execute: initProject,
  }),
  defineTool({
    name: 'dm_submit_stage',
    host: 'independent',
    description: '【数据挖掘流程】只校验并接受当前阶段：读取固定 JSON 工件（01_goal.json…06_delivery.json），校验通过才推进；不能跳步或回退。stage 接受 canonical、数字 1–6 或中文名。所有错误以 {ok:false,error} 返回。',
    parameters: {
      stage: {
        type: 'json',
        description: '阶段：goal/eda/preparation/modeling/evaluation/delivery；别名 1–6 及对应中文名。',
      },
      workspace: workspaceParameter,
    },
    output: jsonOutput,
    execute: submitStage,
  }),
  defineTool({
    name: 'dm_get_status',
    host: 'independent',
    description: '【数据挖掘流程】只读返回当前阶段、每阶段状态/固定工件路径/是否存在/必填字段、下一动作、校验规则摘要与最近历史。项目未初始化时返回 PROJECT_NOT_INITIALIZED。',
    parameters: {
      workspace: workspaceParameter,
    },
    output: jsonOutput,
    execute: getStatus,
  }),
];

export function apply(ctx) {
  for (const tool of tools) ctx.tools.register(tool);
}
