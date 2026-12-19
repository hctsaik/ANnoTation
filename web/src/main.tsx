import { CvReviewEditor } from "./CvReviewEditor";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./annotation-studio.css";
import "./studio-layout.css";
import "./labeling-flow.css";
import "./primary-ux.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {window.parent !== window && location.hash === "#cv-review" ? <CvReviewEditor /> : <App />}
  </React.StrictMode>,
);
