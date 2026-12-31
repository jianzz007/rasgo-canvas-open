import type { ComponentProps } from "react";
import { Zap } from "lucide-react";

export function CreditSymbol({ className, ...props }: ComponentProps<"span">) {
    return (
        <span {...props} className={`inline-flex shrink-0 items-center justify-center leading-none ${className || ""}`}>
            <Zap className="block size-[0.95em] shrink-0 fill-current" strokeWidth={2.4} />
        </span>
    );
}
