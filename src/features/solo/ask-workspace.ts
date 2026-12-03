const prefix = "ask-agent:";

export function askWorkspaceId(agent: string) {
  return `${prefix}${agent}`;
}

export function isAskWorkspace(id: string | undefined) {
  return id?.startsWith(prefix) ?? false;
}

export const openAskChatEvent = "buzz:open-ask-chat";

export type OpenAskChatDetail = {
  scope: string;
  channelId: string;
  workspaceId: string;
};
