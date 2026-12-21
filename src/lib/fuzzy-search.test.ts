import { describe, expect, test } from "bun:test";
import { fuzzySearch } from "./fuzzy-search";

const repositories = [
  "acme-labs/api-gateway",
  "acme-labs/billing-service",
  "alex-morgan/homelab-infra",
  "homelab-tools/grafana-dashboards",
  "home-assistant/core",
  "alex-morgan/Café.Menu",
  "alex-morgan/sync-tool",
].map((fullName) => ({ fullName, status: "synced" }));

const search = (text: string) => fuzzySearch(repositories, text, (repository) => repository.fullName);
const find = (text: string) => {
  const { rows, similar } = search(text);
  return `${similar ? "similar: " : ""}${rows.map((row) => row.fullName.split("/")[1]).join(", ")}`;
};

describe("fuzzySearch", () => {
  test("finds names whatever the separators, word order, case and accents", () => {
    for (const text of ["api-gateway", "api gateway", "apigateway", "API_Gateway", "gateway acme", "acme-labs/api-gateway"]) {
      expect(find(text)).toBe("api-gateway");
    }
    expect(find("cafe menu")).toBe("Café.Menu");
    expect(find("home")).toBe("homelab-infra, grafana-dashboards, core");
  });

  test("searches the owner and the name, not the status", () => {
    expect(find("sync")).toBe("sync-tool");
    expect(find("home-assistant")).toBe("core");
  });

  test("forgives typing errors and abbreviations when nothing contains the search", () => {
    expect(find("gatway")).toBe("similar: api-gateway");
    expect(find("graphana dashbords")).toBe("similar: grafana-dashboards");
    expect(find("biling-sevrice")).toBe("similar: billing-service");
    expect(find("hinfra")).toBe("similar: homelab-infra");
    expect(find("gd")).toBe("similar: grafana-dashboards");
  });

  test("does not add similar names to a search that finds something", () => {
    expect(find("core")).toBe("core");
  });

  test("finds nothing for something else, and everything without a search", () => {
    expect(find("kubernetes")).toBe("");
    expect(find("zzz")).toBe("");
    expect(search("  ").rows).toBe(repositories);
    expect(search("-").rows).toBe(repositories);
  });
});
