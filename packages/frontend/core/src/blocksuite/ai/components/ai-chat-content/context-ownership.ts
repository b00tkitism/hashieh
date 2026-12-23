import type { AIChatSourcePlan } from '../../runtime/chat';
import { MAX_IMAGE_COUNT } from '../ai-chat-input/const';
import type { ChatContextValue } from './type';

export type ChatImageChange =
  | { type: 'append'; images: File[] }
  | { type: 'remove'; images: File[]; index: number };

/**
 * Whether the context was selected for the next message, or something was only
 * taken out of it. What remains still belongs to a message that was sent.
 */
export type ChatContextChange = 'select' | 'remove';

export type ChatContextCapture = {
  readonly value: ChatContextValue;
  readonly isCurrent: () => boolean;
  readonly isUnchanged: () => boolean;
  /**
   * Whether the documents or attachments are still the captured ones, apart from
   * removed ones. False once they were sent or something else was selected.
   */
  readonly holds: (field: 'docs' | 'attachments') => boolean;
  /** Keeps the documents and attachments that were not sent, if it is known. */
  readonly consume: (sent?: AIChatSourcePlan) => boolean;
};

const sourceFields = [
  'snapshot',
  'attachments',
  'combinedElementsMarkdown',
  'docs',
  'html',
] as const;

const selectionFields = [
  'quote',
  'markdown',
  'images',
  ...sourceFields,
] as const;

type ImageOccurrence = { readonly file: File };
type ContextUpdate<Context extends ChatContextValue> = {
  value: Context;
  patch: Partial<Context>;
};

export class ChatContextOwnership<
  Context extends ChatContextValue = ChatContextValue,
> {
  private current?: Context;
  private selectionOwner = {};
  private quoteOwner = {};
  private markdownOwner = {};
  private sourceOwners = new Map<(typeof sourceFields)[number], object>();
  private images: ImageOccurrence[] = [];
  private renderedImages = new WeakMap<File[], readonly ImageOccurrence[]>();

  private synchronize(value: Context) {
    if (this.current === value) return;
    this.current = value;
    this.selectionOwner = {};
    this.quoteOwner = {};
    this.markdownOwner = {};
    this.sourceOwners = new Map(sourceFields.map(field => [field, {}]));
    this.images = value.images.map(file => ({ file }));
    this.renderedImages = new WeakMap();
    this.renderedImages.set(value.images, this.images);
  }

  private commit(patch: Partial<Context>): ContextUpdate<Context> {
    if (!this.current)
      throw new Error('Chat context ownership is not initialized.');
    if (selectionFields.some(field => Object.hasOwn(patch, field)))
      this.selectionOwner = {};
    const value = { ...this.current, ...patch };
    this.current = value;
    this.renderedImages.set(value.images, this.images);
    return { value, patch };
  }

  reset(value: Context) {
    this.synchronize(value);
    return value;
  }

  update(
    value: Context,
    patch: Partial<Context>,
    change: ChatContextChange = 'select'
  ) {
    this.synchronize(value);
    if (Object.hasOwn(patch, 'quote')) this.quoteOwner = {};
    if (Object.hasOwn(patch, 'markdown')) this.markdownOwner = {};
    for (const field of sourceFields) {
      if (change === 'select' && Object.hasOwn(patch, field))
        this.sourceOwners.set(field, {});
    }
    patch = {
      ...patch,
      ...(patch.docs ? { docs: [...patch.docs] } : {}),
      ...(patch.attachments
        ? {
            attachments: patch.attachments.map(attachment => ({
              ...attachment,
            })),
          }
        : {}),
    };
    if (patch.images) {
      this.images = patch.images.map(file => ({ file }));
      patch = { ...patch, images: this.images.map(image => image.file) };
    }
    return this.commit(patch).value;
  }

  updateImages(value: Context, change: ChatImageChange) {
    this.synchronize(value);
    let limited = false;
    if (change.type === 'append') {
      const available = Math.max(0, MAX_IMAGE_COUNT - this.images.length);
      limited = change.images.length > available;
      this.images = [
        ...this.images,
        ...change.images.slice(0, available).map(file => ({ file })),
      ];
    } else {
      const occurrence = this.renderedImages.get(change.images)?.[change.index];
      if (!occurrence || !this.images.includes(occurrence)) return;
      this.images = this.images.filter(image => image !== occurrence);
    }
    const patch: Partial<Context> = {};
    patch.images = this.images.map(image => image.file);
    return {
      ...this.commit(patch),
      limited,
    };
  }

  capture(value: Context) {
    this.synchronize(value);
    const selectionOwner = this.selectionOwner;
    const quoteOwner = this.quoteOwner;
    const markdownOwner = this.markdownOwner;
    const sourceOwners = new Map(this.sourceOwners);
    const images = new Set(this.images);
    let consumed = false;
    const owns = (field: (typeof sourceFields)[number]) =>
      this.sourceOwners.get(field) === sourceOwners.get(field);
    return {
      value: {
        ...value,
        images: [...value.images],
        docs: [...(value.docs ?? [])],
        attachments: (value.attachments ?? []).map(attachment => ({
          ...attachment,
        })),
      },
      isUnchanged: (current: Context) => {
        this.synchronize(current);
        return !consumed && this.selectionOwner === selectionOwner;
      },
      holds: (field: 'docs' | 'attachments') => !consumed && owns(field),
      consume: (
        current: Context,
        sent?: Pick<AIChatSourcePlan, 'docIds' | 'blobIds'>
      ): ContextUpdate<Context> | undefined => {
        if (consumed) return;
        consumed = true;
        this.synchronize(current);
        const patch: Partial<Context> = {};
        if (this.quoteOwner === quoteOwner && current.quote) {
          this.quoteOwner = {};
          patch.quote = '';
        }
        if (this.markdownOwner === markdownOwner && current.markdown) {
          this.markdownOwner = {};
          patch.markdown = '';
        }
        if (owns('snapshot') && current.snapshot != null) patch.snapshot = null;
        if (
          owns('combinedElementsMarkdown') &&
          current.combinedElementsMarkdown != null
        )
          patch.combinedElementsMarkdown = null;
        if (owns('html') && current.html != null) patch.html = null;
        if (owns('docs') && current.docs?.length) {
          const docs = current.docs.filter(
            id => sent && !sent.docIds.includes(id)
          );
          if (docs.length !== current.docs.length) patch.docs = docs;
        }
        if (owns('attachments') && current.attachments?.length) {
          const attachments = current.attachments.filter(
            ({ sourceId }) => sent && !sent.blobIds.includes(sourceId)
          );
          if (attachments.length !== current.attachments.length)
            patch.attachments = attachments;
        }
        const remaining = this.images.filter(image => !images.has(image));
        if (remaining.length !== this.images.length) {
          this.images = remaining;
          patch.images = remaining.map(image => image.file);
        }
        return Object.keys(patch).length
          ? this.commit(patch)
          : { value: current, patch };
      },
    };
  }
}
