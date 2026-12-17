import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import App from "./App";
import "./index.css";
i18n
  .use(initReactI18next)
  .init({
    lng: "en",
    resources: {
      en: {
        translation: {
          chat_window: {
            sources: "Sources",
            document: "Document",
            source_count_one: "1 passage",
            source_count_other: "{{count}} passages",
            similarity_match: "Similarity",
          },
        },
      },
    },
  });
createRoot(document.getElementById("root")).render(<App />);
