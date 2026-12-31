using System.Globalization;
using System.Text;

namespace OwnCore.Blog.Domain;

internal static class MarkdownExport
{
    public static MarkdownFile Render(ExportInput input, bool replaceHeader)
    {
        var draft = input.Draft;
        var edition = input.Edition;
        var start = HeaderEnd(draft.Markdown);
        if (start > 0 && !replaceHeader) throw new DraftError(409, "EXISTING_FRONT_MATTER");

        var output = new StringBuilder("---\nlayout: post\npublished: false\ndisableNunjucks: true\n");
        void Scalar(string name, string text) => output.Append(name).Append(": ").Append(Quote(text)).Append('\n');
        void List(string name, string[] values) => output.Append(name).Append(": [")
            .AppendJoin(", ", values.Select(Quote)).Append("]\n");
        static string Date(DateTimeOffset value) => value.UtcDateTime.ToString("O", CultureInfo.InvariantCulture);

        Scalar("title", draft.Title);
        if (edition.Author is { } author) Scalar("author", author.DisplayName);
        if (edition.DateUtc is { } date) Scalar("date", Date(date));
        Scalar("created", Date(input.CreatedAtUtc));
        Scalar("updated", Date(edition.UpdatedAtUtc));
        if (edition.Slug.Length > 0) Scalar("slug", edition.Slug);
        if (edition.Permalink.Length > 0) Scalar("permalink", edition.Permalink);
        else if (edition.Slug.Length > 0) Scalar("permalink", edition.Slug + "/");
        Scalar("excerpt", edition.Excerpt);
        List("categories", edition.Categories);
        List("tags", edition.Tags);
        List("keywords", edition.Keywords);
        output.Append("---\n").Append(draft.Markdown.AsSpan(start));

        // Titles need not be unique or file-system safe. Keep the identifier outside the document.
        return new($"{draft.ArticleId}-r{draft.Revision}-v{edition.Version}.md", output.ToString());
    }

    // A single line per scalar. Keep supplementary Unicode characters intact instead of
    // producing two isolated \u escapes for YAML readers.
    private static string Quote(string text)
    {
        var result = new StringBuilder("\"");
        foreach (var ch in text)
        {
            switch (ch)
            {
                case '\\': result.Append("\\\\"); break;
                case '"': result.Append("\\\""); break;
                case '\n': result.Append("\\n"); break;
                case '\r': result.Append("\\r"); break;
                case '\t': result.Append("\\t"); break;
                case '\u0085' or '\u2028' or '\u2029' or '\uFEFF' or '\uFFFE' or '\uFFFF':
                    result.Append("\\u").Append(((int)ch).ToString("X4", CultureInfo.InvariantCulture));
                    break;
                default: result.Append(ch); break;
            }
        }
        return result.Append('"').ToString();
    }

    // In a block mapping the colon is followed by a separator or the end of a line.
    // In particular the colon of a URL between horizontal rules is ordinary text.
    private static bool StartsMapping(ReadOnlySpan<char> line)
    {
        line = line.TrimStart();
        if (line.StartsWith("```") || line.StartsWith("~~~")) return false;
        if (line.StartsWith("{")) return line.Contains(':');
        for (var i = 1; i < line.Length; i++)
            if (line[i] == ':' && (i == line.Length - 1 || char.IsWhiteSpace(line[i + 1]))) return true;
        return false;
    }

    // Only a leading delimited mapping is a candidate. Horizontal rules in prose or
    // fenced code must survive. Replacing a candidate requires explicit confirmation.
    private static int HeaderEnd(string markdown)
    {
        var index = markdown.StartsWith('\uFEFF') ? 1 : 0;
        ReadOnlySpan<char> Line()
        {
            var rest = markdown.AsSpan(index);
            var end = rest.IndexOfAny('\r', '\n');
            if (end < 0) { index = markdown.Length; return rest; }
            index += end + 1;
            if (rest[end] == '\r' && index < markdown.Length && markdown[index] == '\n') index++;
            return rest[..end];
        }
        var first = Line().TrimEnd();
        var yaml = first.SequenceEqual("---");
        var json = first.StartsWith("\"") && first.Contains(':');
        if (!yaml && !json) return 0;
        var mapping = json;
        while (index < markdown.Length)
        {
            var line = Line().TrimEnd();
            if (line.SequenceEqual(yaml ? "---" : ";;;")) return mapping ? index : 0;
            if (line.IsEmpty || line[0] == '#') continue;
            if (!mapping && !StartsMapping(line)) return 0;
            mapping = true;
        }
        return 0;
    }
}
