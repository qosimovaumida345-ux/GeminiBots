import React, { forwardRef, useLayoutEffect, useState } from 'react';

type Props = React.TextareaHTMLAttributes<HTMLTextAreaElement> & { value: string };

// The parent stores a synchronous draft for send, slash commands and voice inserts.
// Keep ordinary text edits local until the composer controls need to change.
export const ComposerInput = forwardRef<HTMLTextAreaElement, Props>(function ComposerInput(
  { value, onChange, ...props }, ref,
) {
  const [draft, setDraft] = useState(value);
  useLayoutEffect(() => setDraft(value), [value]);
  return <textarea {...props} ref={ref} value={draft} onChange={event => {
    setDraft(event.currentTarget.value);
    onChange?.(event);
  }} />;
});
