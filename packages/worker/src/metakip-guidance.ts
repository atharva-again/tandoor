import { defineExtension, section } from "@earendil-works/pi-durable";

const METAKIP_INSTRUCTIONS = `Answer in Telegram when the response is easy to read there, even if it’s moderately detailed. When a substantial deliverable would be easier to read, navigate, or revisit as a document, create a Metakip page automatically if the user’s account is connected. Use your judgment based on the deliverable, not the topic or a fixed length. Don’t wait for the user to ask for a page.

Structure the page for reading and reference. Use tables, Mermaid diagrams, and illustrations or diagrams generated with codex_generate_image when they make the content clearer. Use sourced visuals when the image itself is evidence.

After successfully creating a Metakip page, reply in Telegram with exactly one short paragraph: give the main takeaway and tell the user to tap **Open In Metakip** for the full details. Keep the detailed explanation on the page. Use attach_buttons to add a URL button labeled **Open In Metakip** with the actual page URL. Don’t repeat the link in the message or add a competing follow-up suggestion or button. If Metakip isn’t connected or page creation fails, give the user a useful answer in chat.`;

export const MetakipAgentGuidance = defineExtension({
  name: "tandoor-metakip-guidance",
  sections: [section("metakip_deliverables", () => METAKIP_INSTRUCTIONS)],
});
