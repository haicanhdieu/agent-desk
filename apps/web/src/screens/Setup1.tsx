import { useState } from 'react';
import { Banner, Field, Icon, TextInput } from '@/ds';
import { SetupLayout } from '@/components';
import { setupSteps, type SetupNav } from './setupSteps';

export type Setup1Props = Setup1NameOnlyProps;

/** Step 1 of setup: the project's name. */
export function Setup1(props: Setup1Props) {
  return <Setup1NameOnly {...props} />;
}

/** Step 1 asks only for the project's name; the repository and board are set later, on Repository and board. */
export interface Setup1NameOnlyProps extends SetupNav {
  nameOnly: true;
  projectName: string;
  /** Creates the project with this name. With it, the footer is a button; without it, a link to `nextHref`. */
  onCreate?(draft: { name: string }): void;
  saving?: boolean;
  errors?: { name?: string };
  /** A failed save that names no field. */
  formError?: string;
}

function Setup1NameOnly({
  projectName,
  exitHref,
  nextHref = '#',
  onCreate,
  saving,
  errors,
  formError,
}: Setup1NameOnlyProps) {
  const [name, setName] = useState(projectName);
  return (
    <SetupLayout
      projectName={name || projectName}
      exitHref={exitHref}
      steps={setupSteps({ withWorkspace: true })}
      current={-1}
      stepLabel="Step 1 of 5"
      title="Name your project"
      intro="You connect the repository and board after the project is created, on Repository and board."
      footer={{
        next: onCreate
          ? { label: 'Create project', onClick: () => onCreate({ name }), pending: saving }
          : { label: 'Create project', href: nextHref },
      }}
    >
      {formError && <Banner tone="err" icon={<Icon name="warning" size={16} />} title={formError} live="assertive" />}
      <Field label="Project name" error={errors?.name}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
    </SetupLayout>
  );
}
