/** The Inbox's columns, shared by its header and every kind of row. */
export const INBOX_ROW_GRID =
  "@3xl:grid @3xl:grid-cols-[minmax(0,5fr)_minmax(0,6fr)_minmax(0,4fr)_4.5rem_10rem] @3xl:gap-x-5";

export const INBOX_ROW = `relative flex flex-col gap-1.5 px-4 py-3 hover:bg-accent/50 has-[[data-inbox-row]:focus-visible]:bg-accent @3xl:px-6 ${INBOX_ROW_GRID}`;

/** The title link or button, stretched so the whole row opens it. */
export const INBOX_ROW_TARGET =
  "min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset";
