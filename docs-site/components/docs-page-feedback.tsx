import { absoluteUrl } from "@/lib/llm-docs";

const repositoryUrl = "https://github.com/Kaelio/ktx";

type Props = {
  title: string;
  /** Page file relative to content/docs. */
  path: string;
  /** Page URL relative to the site's base path. */
  url: string;
};

export function DocsPageFeedback({ title, path, url }: Props) {
  const editUrl = `${repositoryUrl}/edit/main/docs-site/content/docs/${path}`;
  const issueUrl = `${repositoryUrl}/issues/new?${new URLSearchParams({
    template: "docs_feedback.yml",
    title: `[docs] ${title}`,
    page: absoluteUrl(url),
  })}`;

  return (
    <div className="not-prose flex flex-wrap gap-x-5 gap-y-2 text-sm text-fd-muted-foreground">
      <FeedbackLink href={editUrl}>Suggest edits</FeedbackLink>
      <FeedbackLink href={issueUrl}>Raise issue</FeedbackLink>
    </div>
  );
}

function FeedbackLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="underline-offset-4 transition-colors hover:text-fd-foreground hover:underline"
    >
      {children}
    </a>
  );
}
