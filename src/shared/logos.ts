/** The logo a project has in its own folder, and how to show it. */
export interface ProjectLogo {
  /** Where it is: /api/logos/<id>. */
  id: string;
  /** How wide it is in the round picture, 1 being all of it. More cuts off what is empty around it. */
  size: number;
  /** What it is, when that would make it hard to see on the page behind it. */
  shade: "dark" | "light" | null;
  /** All in one colour, so it can be turned around to be seen. */
  plain: boolean;
}
