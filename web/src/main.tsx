import { CvReviewEditor } from "./CvReviewEditor";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { loadPreferences } from "./preferences";
import { PreferenceNotice } from "./WorkbenchPersonalization";
import "./styles.css";
import "./annotation-studio.css";
import "./studio-layout.css";
import "./labeling-flow.css";
import "./primary-ux.css";

const root = ReactDOM.createRoot(document.getElementById("root")!);
if (window.parent !== window && location.hash === "#cv-review") {
  root.render(<React.StrictMode><CvReviewEditor /></React.StrictMode>);
} else {
  root.render(<main className="boot-screen">正在載入工作台設定…</main>);
  void loadPreferences().then(() => root.render(
    <React.StrictMode><PreferenceNotice /><App /></React.StrictMode>,
  ));
}
