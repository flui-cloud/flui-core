import { STACK_INSTANCE_TOOLS } from './stack-instance.tools';
import { STACK_CLONE_TOOLS } from './stack-clone.tools';
import { ToolDef } from './mcp-tool.util';
import { notedOnce } from './noted-once';
import { untrustedDeep } from './untrusted-text';

const TEXT_MAX = 1000;

/** Copies of a stack, temporary and permanent. What stopped one can be in an application's own words. */
export const STACK_COPY_TOOLS: ToolDef[] = [
  ...STACK_INSTANCE_TOOLS,
  ...STACK_CLONE_TOOLS,
].map((tool) => ({
  ...tool,
  forModel: (data: unknown) => untrustedDeep(notedOnce(data), TEXT_MAX),
}));
