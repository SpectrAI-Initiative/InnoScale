import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchRemotePaperContent } from "./remote-paper-fetcher";

afterEach(() => vi.unstubAllGlobals());

describe("Europe PMC paper full text", () => {
  it("resolves a PubMed identifier and uses the JATS article body", async () => {
    const paragraph = "Open access article body with experimental methods and results. ".repeat(8);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ resultList: { result: [{ pmcid: "PMC1234567" }] } }))
      .mockResolvedValueOnce(new Response(
        `<article><front>Metadata</front><body><p>${paragraph}</p><ref-list>References</ref-list></body></article>`,
      ));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchRemotePaperContent({
      id: "12345678",
      url: "https://pubmed.ncbi.nlm.nih.gov/12345678/",
      source: "pubmed",
    }, 300);
    expect(result.source).toBe("pmc-xml");
    expect(result.fullText).toBe(paragraph.trim().slice(0, 300));
    expect(fetchMock).toHaveBeenNthCalledWith(2,
      "https://www.ebi.ac.uk/europepmc/webservices/rest/PMC1234567/fullTextXML",
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });
});
