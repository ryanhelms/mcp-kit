/**
 * The view's data: the model tool's structuredContent. The server's
 * defineView declares the same shape as its outputSchema, and the kit checks
 * every result against it, so this type and that schema change together.
 */
export interface Issue {
  id: string;
  title: string;
  status: "open" | "in_review" | "closed";
  assignee?: string;
  /** A web link to the issue in the vendor's own app. */
  url?: string;
}

export interface IssueBoardData {
  project: { id: string; name: string };
  rows: Issue[];
  /** How many issues the project has, when the vendor says: the progress bar's total. */
  total?: number;
  /** The vendor's offset for the next page, when there is one. */
  nextOffset?: string;
}
