import type { APIContext } from "astro";
import { createSecureErrorResponse } from "@/lib/utils";
import { auth } from "@/lib/auth";

// GET /api/auth/sso/sp-metadata - Get Service Provider metadata for SAML
export async function GET(context: APIContext) {
  try {
    const url = new URL(context.request.url);
    const providerId = url.searchParams.get("providerId");

    if (!providerId) {
      return new Response(
        JSON.stringify({ error: "Provider ID is required" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    // Get SP metadata using Better Auth's API
    const response = await auth.api.spMetadata({
      query: {
        providerId,
      },
    });

    if (!response.ok) {
      const error = await response.text();
      return new Response(
        JSON.stringify({ error: `Failed to get SP metadata: ${error}` }),
        {
          status: response.status,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    // Better Auth only returns the metadata as XML.
    const metadataXML = await response.text();
    return new Response(metadataXML, {
      status: 200,
      headers: {
        "Content-Type": "application/samlmetadata+xml",
        "Cache-Control": "public, max-age=86400", // Cache for 24 hours
      },
    });
  } catch (error) {
    return createSecureErrorResponse(error, "SP metadata");
  }
}