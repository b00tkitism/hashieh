import type { ChatContextValue } from '../components/ai-chat-content';
import type { ChatMessage } from '../components/ai-chat-messages';

export type ChatContext = Omit<ChatContextValue, 'messages'> & {
  messages: ChatMessage[];
};
