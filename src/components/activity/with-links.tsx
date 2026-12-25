/** Text with its web addresses as links, like the repository a restore made (#810) or a file that could not be copied (#860). */
export function withLinks(text: string) {
  return text.split(/(https?:\/\/[^\s<>"']*[\w/])/g).map((part, index) =>
    index % 2 === 1 ? (
      <a
        key={index}
        href={part}
        target="_blank"
        rel="noopener noreferrer"
        className="underline underline-offset-2"
        // A row that opens on a click stays as it is.
        onClick={(event) => event.stopPropagation()}
      >
        {part}
      </a>
    ) : (
      part
    ),
  );
}
