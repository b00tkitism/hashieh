import {
  Button,
  Checkbox,
  Divider,
  Loading,
  Modal,
  notify,
  Scrollable,
} from '@affine/component';
import { IntegrationService } from '@affine/core/modules/integration';
import type { ReadwisePlan } from '@affine/core/modules/integration/entities/readwise-review';
import type {
  ReadwiseHighlight,
  ReadwiseReview,
} from '@affine/core/modules/integration/type';
import { i18nTime, Trans, useI18n } from '@affine/i18n';
import { InformationFillDuotoneIcon } from '@blocksuite/icons/rc';
import { useLiveData, useService } from '@toeverything/infra';
import clsx from 'clsx';
import {
  type ChangeEvent,
  type Dispatch,
  forwardRef,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Virtuoso } from 'react-virtuoso';

import * as styles from './import-dialog.css';
import { readwiseTrack } from './track';

export const ImportDialog = ({
  onClose,
  review,
  onComplete,
  onUnavailable,
}: {
  onClose: () => void;
  review?: ReadwiseReview;
  onComplete?: () => void;
  onUnavailable?: () => void;
}) => {
  const t = useI18n();
  const readwise = useService(IntegrationService).readwise;
  const crawler = readwise.crawler;

  const [importProgress, setImportProgress] = useState(0);
  const crawlingData = useLiveData(crawler.data$);
  const error = useLiveData(crawler.error$);
  const loading = useLiveData(crawler.crawling$);

  const highlights = useMemo(
    () => crawlingData?.highlights ?? [],
    [crawlingData]
  );
  const books = useMemo(() => crawlingData?.books ?? {}, [crawlingData]);
  const timestamp = crawlingData?.startTime;
  const [stage, setStage] = useState<'select' | 'writing'>('select');
  const abortControllerRef = useRef<AbortController | null>(null);
  const [preview, setPreview] = useState<{
    highlights: ReadwiseHighlight[];
    plan: ReadwisePlan;
  }>();
  const plan = preview?.highlights === highlights ? preview.plan : undefined;
  useEffect(() => {
    if (
      !review ||
      plan ||
      loading ||
      error ||
      !crawlingData?.complete ||
      crawlingData.scope !== review.signal ||
      !review.active()
    )
      return;
    let live = true;
    readwise
      .prepareReview(review, highlights, books)
      .then(plan => {
        if (live && review.active()) setPreview({ highlights, plan });
      })
      .catch(() => {
        if (live) onUnavailable?.();
      });
    return () => {
      live = false;
    };
  }, [
    books,
    crawlingData?.complete,
    crawlingData?.scope,
    error,
    highlights,
    loading,
    onUnavailable,
    plan,
    readwise,
    review,
  ]);

  const onOpenChange = useCallback(
    (open: boolean) => {
      if (!open) onClose();
    },
    [onClose]
  );
  const handleConfirmImport = useCallback(
    (ids: ReadwiseHighlight['id'][]) => {
      if (review && (!plan || abortControllerRef.current || !review.active()))
        return;
      readwiseTrack.confirmIntegrationImport({
        control: 'Readwise import list',
        method: readwise.setting$('lastImportedAt').value
          ? 'withtimestamp'
          : 'new',
      });

      if (ids.length === 0) {
        onClose();
        return;
      }
      setStage('writing');
      const selectedHighlights = highlights.filter(h => ids.includes(h.id));

      const abortController = new AbortController();
      abortControllerRef.current = abortController;
      const signal = review
        ? AbortSignal.any([review.signal, abortController.signal])
        : abortController.signal;

      if (review && plan) {
        plan
          .commit(ids, signal, setImportProgress)
          .then(() => {
            if (!signal.aborted && review.active()) onComplete?.();
          })
          .catch(() => {
            if (!signal.aborted) onUnavailable?.();
          });
        return;
      }

      const startTime = Date.now();
      readwise
        .highlightsToAffineDocs(selectedHighlights.reverse(), books, {
          signal,
          onProgress: setImportProgress,
          onComplete: () => {
            readwiseTrack.completeIntegrationImport({
              total: selectedHighlights.length,
              done: selectedHighlights.length,
              time: (Date.now() - startTime) / 1000,
            });
            if (!review) readwise.updateSetting('lastImportedAt', timestamp);
            (onComplete ?? onClose)();
          },
          onAbort: finished => {
            readwiseTrack.abortIntegrationImport({
              total: selectedHighlights.length,
              done: finished,
              time: (Date.now() - startTime) / 1000,
            });
            notify({
              icon: <InformationFillDuotoneIcon />,
              style: 'normal',
              alignMessage: 'icon',
              title:
                t[
                  'com.affine.integration.readwise.import.abort-notify-title'
                ](),
              message: t.t(
                'com.affine.integration.readwise.import.abort-notify-desc',
                { finished }
              ),
            });
          },
        })
        .catch(error => {
          if (onUnavailable) onUnavailable();
          else console.error(error);
        });
    },
    [
      books,
      highlights,
      onClose,
      onComplete,
      onUnavailable,
      plan,
      readwise,
      review,
      t,
      timestamp,
    ]
  );
  const handleStopImport = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (review) {
      onClose();
      return;
    }
    setStage('select');
    setImportProgress(0);
  }, [onClose, review]);

  const handleRetryCrawl = useCallback(() => {
    crawler.abort();
    crawler.crawl(review ?? null);
  }, [crawler, review]);

  useEffect(() => {
    return () => {
      // reset crawler
      crawler.reset();

      // stop importing
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, [crawler]);

  useEffect(() => {
    if (review && !review.active()) return;
    review?.mounted();
    crawler.crawl(review ?? null);

    return () => {
      crawler.abort();
    };
  }, [crawler, review]);

  return (
    <Modal
      open={true}
      contentOptions={{ className: clsx(styles.importDialog, stage) }}
      onOpenChange={onOpenChange}
      withoutCloseButton={stage === 'writing'}
      persistent={stage === 'writing'}
    >
      {stage === 'select' ? (
        error ? (
          <CrawlerError onRetry={handleRetryCrawl} />
        ) : (
          <SelectStage
            loading={loading || !!(review && !plan)}
            highlights={highlights}
            onClose={onClose}
            guarded={!!review}
            review={plan}
            onConfirm={handleConfirmImport}
            onResetLastImportedAt={handleRetryCrawl}
          />
        )
      ) : (
        <WritingStage progress={importProgress} onStop={handleStopImport} />
      )}
    </Modal>
  );
};

const CrawlerError = ({ onRetry }: { onRetry: () => void }) => {
  const t = useI18n();
  return (
    <>
      <div role="alert">
        {t['com.affine.import-clipper.dialog.errorLoad']()}
      </div>
      <Button onClick={onRetry}>{t['Retry']()}</Button>
    </>
  );
};

const SelectStage = ({
  guarded,
  review,
  loading,
  highlights,
  onClose,
  onConfirm,
  onResetLastImportedAt,
}: {
  review?: ReadwisePlan;
  guarded: boolean;
  loading: boolean;
  highlights: ReadwiseHighlight[];
  onClose: () => void;
  onConfirm: (ids: ReadwiseHighlight['id'][]) => void;
  onResetLastImportedAt: () => void;
}) => {
  const t = useI18n();
  const readwise = useService(IntegrationService).readwise;
  const settings = useLiveData(readwise.settings$);
  const lastImportedAt = settings?.lastImportedAt;
  const [selected, setSelected] = useState<ReadwiseHighlight['id'][]>([]);

  const handleResetLastImportedAt = useCallback(() => {
    if (guarded) return;
    readwiseTrack.startIntegrationImport({
      method: 'cleartimestamp',
      control: 'Readwise import list',
    });
    readwise.updateSetting('lastImportedAt', undefined);
    onResetLastImportedAt();
  }, [guarded, onResetLastImportedAt, readwise]);

  const handleConfirmImport = useCallback(() => {
    onConfirm(selected);
  }, [onConfirm, selected]);

  // select all highlights when highlights changed
  useEffect(() => {
    if (!loading) {
      setSelected(highlights.map(h => h.id));
    }
  }, [highlights, loading]);

  return (
    <>
      <header>
        <h3 className={styles.title}>
          {t['com.affine.integration.readwise.import.title']()}
        </h3>
        <div className={styles.desc}>
          {lastImportedAt && guarded ? (
            t['com.affine.integration.readwise.import.review-from-last']({
              lastImportedAt: i18nTime(lastImportedAt, {
                absolute: { accuracy: 'second' },
              }),
            })
          ) : lastImportedAt ? (
            <Trans
              i18nKey="com.affine.integration.readwise.import.desc-from-last"
              values={{
                lastImportedAt: i18nTime(lastImportedAt, {
                  absolute: { accuracy: 'second' },
                }),
              }}
              components={{
                a: (
                  <a
                    href="#"
                    className={styles.resetLastImportedAt}
                    onClick={handleResetLastImportedAt}
                  ></a>
                ),
              }}
            ></Trans>
          ) : (
            t['com.affine.integration.readwise.import.desc-from-start']()
          )}
        </div>
        <Divider size="thinner" />
      </header>

      <main className={styles.content}>
        {loading ? (
          <div className={styles.loading}>
            <Loading />
            {t['Loading']()}
          </div>
        ) : highlights.length > 0 ? (
          <HighlightTable
            review={review}
            selected={selected}
            setSelected={setSelected}
            highlights={highlights}
          />
        ) : (
          <HighlightEmpty />
        )}
      </main>

      <footer>
        <Divider size="thinner" className={styles.footerDivider} />
        <div className={styles.actions}>
          <Button onClick={onClose}>{t['Cancel']()}</Button>
          <Button
            disabled={
              loading || (selected.length === 0 && highlights.length !== 0)
            }
            variant="primary"
            onClick={handleConfirmImport}
          >
            {t['Confirm']()}
          </Button>
        </div>
      </footer>
    </>
  );
};

const Scroller = forwardRef<HTMLDivElement>(function Scroller(props, ref) {
  return (
    <Scrollable.Root>
      <Scrollable.Viewport ref={ref} {...props}></Scrollable.Viewport>
      <Scrollable.Scrollbar />
    </Scrollable.Root>
  );
});

const SelectionBox = ({
  label,
  checked,
  onChange,
}: {
  label?: string;
  checked: boolean;
  onChange: (event: ChangeEvent<HTMLInputElement>, checked: boolean) => void;
}) =>
  label ? (
    <input
      className={styles.reviewChoice}
      type="checkbox"
      aria-label={label}
      checked={checked}
      onChange={event => onChange(event, event.currentTarget.checked)}
    />
  ) : (
    <Checkbox checked={checked} onChange={onChange} />
  );

const HighlightTable = ({
  review,
  selected,
  setSelected,
  highlights,
}: {
  review?: ReadwisePlan;
  selected: ReadwiseHighlight['id'][];
  setSelected: Dispatch<SetStateAction<ReadwiseHighlight['id'][]>>;
  highlights: ReadwiseHighlight[];
}) => {
  const t = useI18n();
  const readwise = useService(IntegrationService).readwise;
  const [updatedMap, setUpdatedMap] =
    useState<
      Record<ReadwiseHighlight['id'], ReadwiseHighlight['updated_at']>
    >();
  const syncNewHighlights = useLiveData(
    useMemo(() => readwise.setting$('syncNewHighlights'), [readwise])
  );
  const updateStrategy = useLiveData(
    useMemo(() => readwise.setting$('updateStrategy'), [readwise])
  );

  useEffect(() => {
    if (review) return;
    readwise
      .getRefs()
      .then(refs => {
        setUpdatedMap(
          refs.reduce(
            (acc, ref) => {
              acc[ref.refMeta.highlightId] = ref.refMeta.updatedAt;
              return acc;
            },
            {} as Record<string, string>
          )
        );
      })
      .catch(console.error);
  }, [readwise, review]);

  const handleToggleSelectAll = useCallback(
    (_: ChangeEvent, checked: boolean) => {
      readwiseTrack.selectIntegrationImport({
        method: 'all',
        option: checked ? 'on' : 'off',
        control: 'Readwise import list',
      });
      setSelected(checked ? highlights.map(h => h.id) : []);
    },
    [highlights, setSelected]
  );

  return (
    <div className={styles.table}>
      <div className={styles.tableHeadRow}>
        <div className={styles.tableCellSelect}>
          <SelectionBox
            label={
              review
                ? t['com.affine.page.group-header.select-all']()
                : undefined
            }
            checked={selected.length === highlights.length}
            onChange={handleToggleSelectAll}
          />
        </div>
        <div className={styles.tableCellTitle}>
          {t['com.affine.integration.readwise.import.cell-h-content']()}
        </div>
        <div className={styles.tableCellTodo}>
          {t['com.affine.integration.readwise.import.cell-h-todo']()}
        </div>
        <div className={styles.tableCellTime}>
          {t['com.affine.integration.readwise.import.cell-h-time']()}
        </div>
      </div>
      <Virtuoso
        className={styles.tableContent}
        totalCount={highlights.length}
        itemContent={idx => {
          const highlight = highlights[idx];
          const localUpdatedAt = updatedMap?.[highlight.id];
          const readwiseUpdatedAt = highlight.updated_at;
          const target = review?.targets.get(highlight.id);
          const action =
            target?.action ??
            readwise.getAction({
              localUpdatedAt,
              remoteUpdatedAt: readwiseUpdatedAt,
              updateStrategy,
              syncNewHighlights,
            });
          return (
            <li className={styles.tableBodyRow}>
              <div className={styles.tableCellSelect}>
                <SelectionBox
                  label={review ? highlight.text.slice(0, 128) : undefined}
                  checked={selected.includes(highlight.id)}
                  onChange={(_: ChangeEvent, checked: boolean) => {
                    readwiseTrack.selectIntegrationImport({
                      method: 'single',
                      option: checked ? 'on' : 'off',
                      control: 'Readwise import list',
                    });
                    setSelected(
                      checked
                        ? [...selected, highlight.id]
                        : selected.filter(id => id !== highlight.id)
                    );
                  }}
                />
              </div>
              {target ? (
                <div className={styles.reviewText}>
                  {target.action !== 'skip' && (
                    <div>
                      {t['com.affine.plugins.workspace-destination']()}{' '}
                      <bdi>{target.title}</bdi>{' '}
                      {target.docId && <bdi>({target.docId})</bdi>}
                    </div>
                  )}
                  <div dir="auto">{highlight.text}</div>
                  {highlight.note && (
                    <div>
                      {t['com.affine.plugins.confirm.doc']()}{' '}
                      <bdi>{highlight.note}</bdi>
                    </div>
                  )}
                  {target.author && (
                    <div>
                      {t['com.affine.integration.readwise-prop.author']()}{' '}
                      <bdi>{target.author}</bdi>
                    </div>
                  )}
                  <div>
                    {t['Created']()}{' '}
                    <bdi>
                      {i18nTime(highlight.created_at, {
                        absolute: { accuracy: 'second' },
                      })}
                    </bdi>
                  </div>
                  <div>
                    <bdi>{highlight.readwise_url}</bdi>
                  </div>
                </div>
              ) : (
                <div className={styles.tableCellTitle}>
                  <a
                    href={highlight.readwise_url}
                    target="_blank"
                    rel="noreferrer"
                    className={styles.tableCellLink}
                  >
                    {highlight.text}
                  </a>
                </div>
              )}
              <div className={styles.tableCellTodo}>
                {action === 'new' ? (
                  <span className={styles.todoNew}>
                    {t['com.affine.integration.readwise.import.todo-new']()}
                  </span>
                ) : action === 'skip' ? (
                  <span className={styles.todoSkip}>
                    {t['com.affine.integration.readwise.import.todo-skip']()}
                  </span>
                ) : (
                  <span className={styles.todoUpdate}>
                    {t['com.affine.integration.readwise.import.todo-update']()}
                  </span>
                )}
              </div>
              <div className={styles.tableCellTime}>
                {i18nTime(readwiseUpdatedAt, {
                  absolute: { accuracy: 'second' },
                })}
              </div>
            </li>
          );
        }}
        components={{ Scroller }}
      />
    </div>
  );
};
const HighlightEmpty = () => {
  const t = useI18n();
  return (
    <div className={styles.empty}>
      {t['com.affine.integration.readwise.import.empty']()}
    </div>
  );
};

const WritingStage = ({
  progress,
  onStop,
}: {
  progress: number;
  onStop: () => void;
}) => {
  const t = useI18n();
  return (
    <>
      <header className={styles.importingHeader}>
        <Loading
          speed={0}
          progress={progress}
          className={styles.importingLoading}
          size={24}
          strokeWidth={3}
        />
        <h3 className={styles.importingTitle}>
          {t['com.affine.integration.readwise.import.importing']()}
        </h3>
      </header>

      <main className={styles.importingDesc}>
        {t['com.affine.integration.readwise.import.importing-desc']()}
      </main>

      <footer className={styles.importingFooter}>
        <Button variant="error" onClick={onStop}>
          {t['com.affine.integration.readwise.import.importing-stop']()}
        </Button>
      </footer>
    </>
  );
};
