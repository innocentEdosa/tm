import React from "react";

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  error?: string;
  hint?: string;
  /** Decoration rendered inside the input's own left/right edge (e.g. a small icon) — generic
   * `ReactNode` slots, not coupled to any particular icon set, so this component stays reusable
   * outside the Form Builder too. (Named `prefixIcon`/`suffixIcon` rather than the shorter
   * `prefix`/`suffix` — those collide with `InputHTMLAttributes`' own rarely-used RDFa `prefix`
   * attribute.) Purely presentational: neither slot is focusable or part of the input's accessible
   * name, so a caller passing an icon should mark it `aria-hidden` itself (every Form Builder field
   * component that resolves one from `@tm/form-builder`'s icon registry already does). Input
   * padding adjusts automatically so long placeholder/value text never runs under either slot. */
  prefixIcon?: React.ReactNode;
  suffixIcon?: React.ReactNode;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ label, error, hint, id, className = "", prefixIcon, suffixIcon, style, ...props }, ref) => {
    const inputId = id ?? props.name;
    // Inline `style`, not a `pl-10`/`pr-10` class — `.field-input` already sets its own horizontal
    // padding via the `px-4` *shorthand* (`padding-inline`), and a same-specificity class-vs-class
    // override between a shorthand and a longhand only wins by whichever happens to land later in
    // Tailwind's generated stylesheet — an implementation detail that can silently flip as
    // unrelated utility classes are added elsewhere in the app. An inline style always wins over
    // any class, so text can never end up rendering under an icon regardless of build output order.
    const input = (
      <input
        ref={ref}
        id={inputId}
        className={`field-input ${className}`.trim()}
        aria-invalid={error ? true : undefined}
        style={{ ...style, ...(prefixIcon ? { paddingLeft: "2.5rem" } : {}), ...(suffixIcon ? { paddingRight: "2.5rem" } : {}) }}
        {...props}
      />
    );
    return (
      <div>
        {label && (
          <label htmlFor={inputId} className="field-label">
            {label}
            {props.required && <span className="field-required"> *</span>}
          </label>
        )}
        {hint && <p className="field-hint">{hint}</p>}
        {prefixIcon || suffixIcon ? (
          <div className="relative">
            {prefixIcon && (
              <span className="pointer-events-none absolute left-3 top-1/2 flex -translate-y-1/2 items-center text-disabled">{prefixIcon}</span>
            )}
            {input}
            {suffixIcon && (
              <span className="pointer-events-none absolute right-3 top-1/2 flex -translate-y-1/2 items-center text-disabled">{suffixIcon}</span>
            )}
          </div>
        ) : (
          input
        )}
        {error && <p className="field-error">{error}</p>}
      </div>
    );
  },
);
Input.displayName = "Input";
