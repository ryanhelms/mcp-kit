import { createRoot } from "react-dom/client";
import { connectView } from "@ryanhelms/mcp-kit/view";
import { ViewProvider } from "@ryanhelms/mcp-kit/view/react";
import "@ryanhelms/mcp-kit/view/tokens.css";
import "./styles.css";
import { IssueBoardPage } from "./pages/IssueBoardPage/IssueBoardPage";
import { VIEW } from "./view.config";

// Connect once, outside React: under StrictMode a component would connect
// twice and the host would see two handshakes.
const view = connectView(VIEW);

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <ViewProvider view={view}>
      <IssueBoardPage />
    </ViewProvider>,
  );
}
