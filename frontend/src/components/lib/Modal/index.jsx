import { Children } from "react";
import { createPortal } from "react-dom";
import { X } from "@phosphor-icons/react";
import { useModalEscape } from "@/hooks/useModalEscape";

/** @type {Record<string, string>} max-width per size, matched to the Figma modal frames */
const SIZE_CLASSES = {
  sm: "max-w-[400px]",
  md: "max-w-[500px]",
  lg: "max-w-[640px]",
  xl: "max-w-[868px]",
};

/**
 * Single, reusable modal shell for the app. Renders a centered, blurred
 * backdrop and the uniform modal card, then portals to the app root. Compose
 * the inner layout with the exported `ModalHeader`, `ModalBody`, and
 * `ModalFooter` pieces - the body stays unopinionated and accepts whatever JSX
 * you need.
 *
 * For modals that are not card-shaped (lightboxes, citations, etc.) pass
 * `variant="bare"` to skip the card chrome and just center the children.
 *
 * @param {Object} props - Component props
 * @param {import("react").ReactNode} props.children - The DOM/JSX to render inside the modal
 * @param {boolean} props.isOpen - Renders the modal when true
 * @param {() => void} [props.onClose] - Called when the modal requests to close (e.g. Escape key)
 * @param {"sm"|"md"|"lg"|"xl"} [props.size="md"] - Card max-width preset (400/500/640/868px)
 * @param {"default"|"bare"} [props.variant="default"] - `default` renders the uniform card; `bare` centers raw children
 * @param {string} [props.className] - Extra classes appended to the backdrop container (e.g. a higher `z-` to clear a page's fixed top bar)
 * @param {boolean} [props.closeOnEsc=true] - Whether pressing Escape calls `onClose`. Some modals require a forced choice and should opt out.
 * @param {boolean} [props.noPortal=false] - Render inline instead of portaling to #root. Used for sub-DOM modals that must render as a child element.
 *   Note: this can impact the backdrop presentation due to conflicting DOM positions, so double check it renders as desired.
 */
export default function Modal({
  children,
  isOpen,
  onClose,
  size = "md",
  variant = "default",
  className = "",
  closeOnEsc = true,
  noPortal = false,
}) {
  useModalEscape(isOpen && closeOnEsc, onClose);

  if (!isOpen) return null;

  const backdrop =
    `bg-black/60 backdrop-blur-sm fixed top-0 left-0 outline-none w-screen h-screen flex items-center justify-center z-99 ${className}`.trim();

  if (variant === "bare") {
    const bare = <div className={backdrop}>{children}</div>;
    if (noPortal) return bare;
    return createPortal(bare, document.getElementById("root"));
  }

  const content = (
    <div className={backdrop}>
      <div
        className={`relative w-full ${SIZE_CLASSES[size] || SIZE_CLASSES.md} mx-4 flex flex-col gap-y-5 p-6 rounded-lg shadow-xs max-h-[90vh] overflow-y-auto bg-zinc-900 light:bg-white border border-zinc-800 light:border-slate-300`}
      >
        {children}
      </div>
    </div>
  );

  if (noPortal) return content;
  return createPortal(content, document.getElementById("root"));
}

/**
 * Modal header: title (required), optional muted subtitle, and a close button.
 *
 * @param {Object} props - Component props
 * @param {import("react").ReactNode} props.title - The header title
 * @param {import("react").ReactNode} [props.subtitle] - Muted helper line under the title
 * @param {() => void} [props.onClose] - Renders the close button when provided
 * @param {import("react").ReactNode} [props.children] - Extra header content rendered below the subtitle
 */
export function ModalHeader({ title, subtitle, onClose, children }) {
  return (
    <div className="flex flex-col gap-y-1 w-full">
      <div className="flex items-start justify-between gap-x-2 w-full">
        <h3 className="text-base font-semibold text-slate-50 light:text-slate-900 break-words">
          {title}
        </h3>
        {onClose && (
          <button
            onClick={onClose}
            type="button"
            aria-label="Close"
            className="border-none bg-transparent p-1 -m-1 rounded-lg text-slate-50 light:text-slate-900 hover:bg-zinc-800 light:hover:bg-slate-100 transition-colors duration-200"
          >
            <X size={16} weight="bold" />
          </button>
        )}
      </div>
      {subtitle && (
        <p className="text-xs text-zinc-400 light:text-slate-600">{subtitle}</p>
      )}
      {children}
    </div>
  );
}

/**
 * Modal body: the unopinionated content region. Stacks children with the
 * standard field spacing; pass `className` to override the layout.
 *
 * @param {Object} props - Component props
 * @param {import("react").ReactNode} props.children - Body content
 * @param {string} [props.className] - Extra classes appended to the body container
 */
export function ModalBody({ children, className = "" }) {
  return (
    <div className={`flex flex-col gap-y-4 w-full ${className}`}>
      {children}
    </div>
  );
}
