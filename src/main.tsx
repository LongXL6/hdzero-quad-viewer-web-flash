import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import Flasher from "./Flasher";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Flasher />
  </StrictMode>,
);
