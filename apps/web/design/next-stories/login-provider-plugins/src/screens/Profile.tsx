import { Banner, Icon, Skeleton } from '@/ds';
import { PageHeader } from '@/components/PageHeader';
import { RouteLoadError } from '@/components/RouteStates';
import { SignInMethodRow, type SignInMethodView } from '@/components/SignInMethodRow';
import groupStyles from '@/components/LinkedAccountGroup.module.css';
import styles from '@/screens/Screens.module.css';

/** What a failed add or removal says above the sections; the rows below are the truth and stay as they are. */
export type ProfileBanner =
  { kind: 'addFailed' } | { kind: 'removeFailed'; method: string; requestId?: string | undefined };

export interface ProfileProps {
  state: 'loading' | 'error' | 'ready';
  methods: readonly SignInMethodView[];
  banner?: ProfileBanner | null | undefined;
  /** The support reference of a failed load. */
  requestId?: string | undefined;
  onRetry: () => void;
  /** The method whose Add is in flight. */
  addingMethodId?: string | undefined;
  onAddMethod: (method: SignInMethodView) => void;
  onRemoveMethod: (method: SignInMethodView) => void;
}

/** Profile: the signed-in person's sign-in methods, in the shell without an organization. Presentational: the route owns the data and the flows. */
export function Profile({
  state,
  methods,
  banner,
  requestId,
  onRetry,
  addingMethodId,
  onAddMethod,
  onRemoveMethod,
}: ProfileProps) {
  return (
    <main className={styles.shellMain} id="main">
      <PageHeader title="Profile" />
      {state === 'loading' && (
        <div className={groupStyles.narrow}>
          <div className={groupStyles.loading} aria-busy="true" role="status" aria-label="Loading">
            <span aria-hidden="true">
              <Skeleton variant="block" height={22} width={160} />
            </span>
            <span aria-hidden="true">
              <Skeleton variant="block" height={52} width="100%" />
            </span>
            <span aria-hidden="true">
              <Skeleton variant="block" height={52} width="100%" />
            </span>
          </div>
        </div>
      )}
      {state === 'error' && <RouteLoadError title="Internal server error" requestId={requestId} onRetry={onRetry} />}
      {state === 'ready' && (
        <div className={groupStyles.narrow}>
          {banner && <ProfileNotice banner={banner} />}
          <section className={groupStyles.section} aria-labelledby="profile-methods">
            <h2 id="profile-methods" className={groupStyles.sectionTitle}>
              Sign-in methods
            </h2>
            <ul className={groupStyles.list}>
              {methods.map((m) => (
                <SignInMethodRow
                  key={m.id}
                  name={m.name}
                  added={m.added}
                  isLast={m.added && m.last === true}
                  adding={addingMethodId === m.id}
                  onAdd={() => onAddMethod(m)}
                  onRemove={() => onRemoveMethod(m)}
                />
              ))}
            </ul>
          </section>
        </div>
      )}
    </main>
  );
}

function ProfileNotice({ banner }: { banner: ProfileBanner }) {
  const icon = <Icon name="warning" size={16} />;
  if (banner.kind === 'addFailed') {
    return (
      <Banner
        tone="err"
        icon={icon}
        live="assertive"
        centered
        title="Could not add that sign-in method. The provider refused it or its email does not match yours."
      />
    );
  }
  return (
    <Banner tone="err" icon={icon} live="assertive" centered title={`Could not remove ${banner.method}`}>
      {banner.requestId !== undefined && <span className={groupStyles.request}>Request ID: {banner.requestId}</span>}
    </Banner>
  );
}
