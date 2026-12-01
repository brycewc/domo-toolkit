import { Button, Checkbox, CheckboxGroup, Description, Link, Modal, Tooltip } from '@heroui/react';
import { Fragment, useMemo } from 'react';

import { Alert } from '@/components/Alert';
import { AlertStatusIcon } from '@/components/AlertStatusIcon';
import { ObjectTypeIcon } from '@/components/ObjectTypeIcon';
import { ExcludeButton } from '@/components/views/ExcludeButton';
import { buildObjectUrl } from '@/components/views/migrateDownstream/contentTypes';
import IconInfoCircle from '@icons/info-circle.svg?react';
import IconX from '@icons/x.svg?react';

// Warns that a column being remapped also exists on another input of a dataflow,
// where the rewrite would hit references from that input too. `collisions` are
// the scan's entries for this column, already limited to selected dataflows.
export function DataflowCollisionAlert({
  collisions,
  columnName,
  isExcludeDisabled = false,
  onExclude,
  onOpenDetails,
  origin
}) {
  const byDataflow = useMemo(() => groupCollisionsByDataflow(collisions), [collisions]);
  if (byDataflow.length === 0) return null;

  const single = byDataflow.length === 1 ? byDataflow[0] : null;
  const singleUrl = single ? buildObjectUrl('dataflows', { id: single.dataflowId, name: single.dataflowName }, origin) : null;

  return (
    <Alert className='w-full' status='warning' variant='transparent'>
      <Alert.Content>
        <Alert.Title className='flex items-start gap-1'>
          <AlertStatusIcon />
          <span>
            Cross-Input Collision: <span className='font-mono font-bold break-all'>{columnName}</span> also exists on{' '}
            {single ? (
              <>
                another input of{' '}
                <span>
                  <ObjectTypeIcon className='mr-0.5 inline size-3.5 align-middle' typeId='DATAFLOW_TYPE' />
                  {singleUrl ? (
                    <Link
                      className='inline! text-current no-underline decoration-accent hover:text-accent hover:underline'
                      href={singleUrl}
                      target='_blank'
                      title={single.dataflowName}
                    >
                      {single.dataflowName}
                    </Link>
                  ) : (
                    single.dataflowName
                  )}
                </span>
              </>
            ) : (
              <>
                other inputs of {byDataflow.length} dataflows{' '}
                <span className='inline-flex align-middle'>
                  <Tooltip delay={300}>
                    <Button
                      isIconOnly
                      aria-label={`Show dataflows where ${columnName} collides`}
                      className='size-4 min-h-0 p-0 text-current hover:opacity-70'
                      size='sm'
                      variant='ghost'
                      onPress={onOpenDetails}
                    >
                      <IconInfoCircle className='size-3.5' />
                    </Button>
                    <Tooltip.Content className='max-w-60'>
                      Click to view dataflows with a column that has the same name
                    </Tooltip.Content>
                  </Tooltip>
                </span>
              </>
            )}
          </span>
        </Alert.Title>
        <Alert.Description>
          Remapping will rewrite every reference to <span className='font-mono font-medium break-all'>{columnName}</span> in
          the affected dataflow
          {single ? '' : 's'}, including refs that came from{' '}
          {single
            ? single.otherInputs.map((input, i) => {
                const inputUrl = buildObjectUrl('datasets', { id: input.id, name: input.name }, origin);
                return (
                  <Fragment key={input.id}>
                    {i > 0 ? ', ' : ''}
                    <span>
                      <ObjectTypeIcon className='mr-0.5 inline size-3.5 align-middle' typeId='DATA_SOURCE' />
                      {inputUrl ? (
                        <Link
                          className='inline! font-medium text-current no-underline decoration-accent hover:text-accent hover:underline'
                          href={inputUrl}
                          target='_blank'
                          title={input.name}
                        >
                          {input.name}
                        </Link>
                      ) : (
                        <span className='font-medium'>{input.name}</span>
                      )}
                    </span>
                  </Fragment>
                );
              })
            : 'other inputs'}
          . Consider leaving this unmapped and fixing the dataflow manually.
        </Alert.Description>
        <ExcludeButton
          ids={byDataflow.map((df) => dataflowLeafId(df.dataflowId))}
          isDisabled={isExcludeDisabled}
          label={single ? 'Exclude This DataFlow' : 'Exclude These DataFlows'}
          onExclude={onExclude}
        />
      </Alert.Content>
    </Alert>
  );
}

// `collisions` is the column's full, unfiltered list, so a dataflow excluded
// here stays listed and can be checked again.
export function DataflowCollisionModal({
  collisions,
  columnName,
  isOpen,
  isSelected,
  isSelectionDisabled = false,
  onOpenChange,
  onToggleItems,
  origin
}) {
  const byDataflow = useMemo(
    () =>
      groupCollisionsByDataflow(collisions).sort((a, b) => (a.dataflowName || '').localeCompare(b.dataflowName || '')),
    [collisions]
  );
  const selectedValues = byDataflow
    .map((df) => dataflowLeafId(df.dataflowId))
    .filter((id) => isSelected?.(id));

  const handleChange = (values) => {
    const next = new Set(values);
    const current = new Set(selectedValues);
    onToggleItems?.({
      add: [...next].filter((id) => !current.has(id)),
      remove: [...current].filter((id) => !next.has(id))
    });
  };

  return (
    <Modal.Backdrop isOpen={isOpen} onOpenChange={onOpenChange}>
      <Modal.Container className='p-1' placement='center' scroll='outside'>
        <Modal.Dialog className='p-2 pt-3'>
          <Modal.CloseTrigger className='absolute top-2 right-2' variant='ghost'>
            <IconX />
          </Modal.CloseTrigger>
          <Modal.Header>
            <Modal.Heading className='flex min-w-0 flex-col gap-1 pr-6'>
              <span className='font-mono break-all'>{columnName}</span>
              <Description>
                Also on another input of {byDataflow.length} dataflow{byDataflow.length === 1 ? '' : 's'}
                {onToggleItems ? `, ${selectedValues.length} selected` : ''}.
              </Description>
            </Modal.Heading>
          </Modal.Header>
          <Modal.Body className='flex max-h-[60vh] flex-col gap-3 overflow-y-auto text-foreground'>
            <CheckboxGroup
              aria-label='Dataflows to migrate'
              className='flex min-w-0 flex-col gap-1'
              isDisabled={!onToggleItems || isSelectionDisabled}
              value={selectedValues}
              onChange={handleChange}
            >
              {byDataflow.map((df) => {
                const url = buildObjectUrl('dataflows', { id: df.dataflowId, name: df.dataflowName }, origin);
                const leafId = dataflowLeafId(df.dataflowId);
                return (
                  <div className='flex min-w-0 items-center gap-1.5' key={df.dataflowId}>
                    {onToggleItems && (
                      <Checkbox
                        aria-label={df.dataflowName}
                        className='mt-0! shrink-0'
                        value={leafId}
                        variant='secondary'
                      >
                        <Checkbox.Content>
                          <Checkbox.Control>
                            <Checkbox.Indicator />
                          </Checkbox.Control>
                        </Checkbox.Content>
                      </Checkbox>
                    )}
                    <ObjectTypeIcon className='size-4 shrink-0' typeId='DATAFLOW_TYPE' />
                    {url ? (
                      <Link
                        href={url}
                        target='_blank'
                        title={df.dataflowName}
                        className={`min-w-0 truncate text-sm no-underline decoration-accent underline-offset-2 hover:text-accent hover:underline ${
                          onToggleItems && !selectedValues.includes(leafId) ? 'text-muted' : ''
                        }`}
                      >
                        {df.dataflowName}
                      </Link>
                    ) : (
                      <span className='min-w-0 truncate text-sm' title={df.dataflowName}>
                        {df.dataflowName}
                      </span>
                    )}
                  </div>
                );
              })}
            </CheckboxGroup>
          </Modal.Body>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

function dataflowLeafId(dataflowId) {
  return `dataflows:${dataflowId}`;
}

// Many other inputs can share the column name; the user mostly cares which
// dataflows are affected, so each dataflow's other inputs are deduped by id.
function groupCollisionsByDataflow(collisions) {
  if (!collisions || collisions.length === 0) return [];
  const m = new Map();
  for (const c of collisions) {
    if (!m.has(c.dataflowId)) m.set(c.dataflowId, { dataflowName: c.dataflowName, otherInputs: new Map() });
    m.get(c.dataflowId).otherInputs.set(c.otherInputId, c.otherInputName);
  }
  return [...m.entries()].map(([id, v]) => ({
    dataflowId: id,
    dataflowName: v.dataflowName,
    otherInputs: [...v.otherInputs].map(([inputId, name]) => ({ id: inputId, name }))
  }));
}
