export const TAG_COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'violet', 'pink'] as const;

export type TagColor = (typeof TAG_COLORS)[number];

export const isTagColor = (value: unknown): value is TagColor => typeof value === 'string' && (TAG_COLORS as readonly string[]).includes(value);
