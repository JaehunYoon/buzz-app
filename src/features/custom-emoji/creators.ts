import { Service, type Context } from "@deepseek-ai/cordis";
import type { ComponentType } from "react";
import { createContributions } from "../../plugins/contributions";

export type CustomEmojiCreatorProps = Readonly<{
  signal: AbortSignal;
  accept(file: File): Promise<boolean>;
  cancel(): void;
  registerEscapeHandler(handler: () => boolean): () => void;
}>;

export type CustomEmojiCreator = Readonly<{
  id: string;
  label: string;
  component: ComponentType<CustomEmojiCreatorProps>;
}>;

export type CustomEmojiCreators = {
  register(creator: CustomEmojiCreator): void;
};

export class CustomEmojiCreatorsService
  extends Service
  implements CustomEmojiCreators
{
  private readonly entries;

  constructor(ctx: Context) {
    super(ctx, "customEmojiCreators");
    this.entries = createContributions<CustomEmojiCreator>(ctx);
  }

  snapshot = () => this.entries.snapshot();
  subscribe = (listener: () => void) => this.entries.subscribe(listener);

  register(creator: CustomEmojiCreator) {
    if (
      !/^[a-z0-9][a-z0-9._-]*$/.test(creator.id) ||
      !creator.label?.trim() ||
      typeof creator.component !== "function"
    )
      throw new Error("Custom emoji creators need an id, label and component");
    this.entries.register(this.ctx, creator);
  }
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    customEmojiCreators: CustomEmojiCreatorsService;
  }
}
