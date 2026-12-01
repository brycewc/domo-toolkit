import { Chip, Disclosure } from '@heroui/react';

import { Alert } from '@/components/Alert';
import { AlertStatusIcon } from '@/components/AlertStatusIcon';
import { ExcludeButton } from '@/components/views/ExcludeButton';
import IconChevronDown from '@icons/chevron-down.svg?react';

export function ReconciliationWarnings({
  appColumnCollisions,
  hasMismatches,
  isExcludeDisabled,
  isScanning,
  jupyterColumnWarnings,
  mergeableDataflows,
  onExclude,
  originName,
  scanResult,
  scriptDataflowWarnings,
  sqlDataflowWarnings,
  targetLabel,
  unrepointableDataflows,
  unrepointableDatasets,
  usedUnmappedColumns,
  viewFusionWarnings
}) {
  const scanSettled = Boolean(hasMismatches && !isScanning && scanResult);
  const names = (list) => list.map((x) => x.name || x.id).join(', ');
  const warnings = [];

  if (scanSettled && usedUnmappedColumns.length > 0) {
    warnings.push({
      body: 'Best practice is to align schemas before migrating content. Proceeding here is your responsibility; broken column references can cause cards to render blank, dataflows to fail, and views to error. Validate every result.',
      key: 'mismatched-columns',
      title:
        usedUnmappedColumns.length === 1
          ? "1 Used Column Doesn't Match"
          : `${usedUnmappedColumns.length} Used Columns Don't Match`
    });
  }

  if (scanSettled && sqlDataflowWarnings.length > 0) {
    warnings.push({
      body: `${names(sqlDataflowWarnings)} reference this dataset in SQL that can't be remapped automatically. The input is repointed on migrate, but you'll need to update the SQL by hand.`,
      exclude: excludeAction('dataflows', sqlDataflowWarnings, 'SQL DataFlow'),
      key: 'sql-dataflows',
      title:
        sqlDataflowWarnings.length === 1
          ? '1 SQL DataFlow Needs Manual Review'
          : `${sqlDataflowWarnings.length} SQL DataFlows Need Manual Review`
    });
  }

  if (scanSettled && scriptDataflowWarnings.length > 0) {
    warnings.push({
      body: `${names(scriptDataflowWarnings)} reference this dataset's columns inside a Python or R script tile, which can't be renamed automatically. The input is repointed on migrate, but you'll need to update the script by hand.`,
      exclude: excludeAction('dataflows', scriptDataflowWarnings, 'Script DataFlow'),
      key: 'script-dataflows',
      title:
        scriptDataflowWarnings.length === 1
          ? '1 Script DataFlow Needs Manual Review'
          : `${scriptDataflowWarnings.length} Script DataFlows Need Manual Review`
    });
  }

  if (scanSettled && viewFusionWarnings.length > 0) {
    warnings.push({
      body: `${names(viewFusionWarnings)} use this dataset's columns inside calculated columns. Those column references are remapped automatically, but double-check the calculations after migrating.`,
      exclude: excludeAction('datasets', viewFusionWarnings, 'Fused View'),
      key: 'fused-views',
      title:
        viewFusionWarnings.length === 1
          ? '1 Fused View Needs Manual Review'
          : `${viewFusionWarnings.length} Fused Views Need Manual Review`
    });
  }

  if (jupyterColumnWarnings.length > 0) {
    warnings.push({
      body: `${names(jupyterColumnWarnings)} read this dataset's columns in notebook code, which can't be rewritten automatically. The input is repointed on migrate, but you'll need to update the notebook by hand.`,
      exclude: excludeAction('jupyterWorkspaces', jupyterColumnWarnings, 'Jupyter Workspace'),
      key: 'jupyter-workspaces',
      title:
        jupyterColumnWarnings.length === 1
          ? '1 Jupyter Workspace Needs Manual Review'
          : `${jupyterColumnWarnings.length} Jupyter Workspaces Need Manual Review`
    });
  }

  if (mergeableDataflows.length > 0) {
    warnings.push({
      body: `${names(mergeableDataflows)} already read ${targetLabel}. Their input tile for ${originName} will be merged into the one they already have, and every tile reading it will be repointed.`,
      key: 'mergeable-dataflows',
      title:
        mergeableDataflows.length === 1
          ? '1 DataFlow Already Reads the Target'
          : `${mergeableDataflows.length} DataFlows Already Read the Target`
    });
  }

  if (unrepointableDataflows.length > 0) {
    warnings.push({
      body: `${names(unrepointableDataflows)} already read ${targetLabel} and run on SQL, where merging the two inputs would mean rewriting their SQL. They'll be skipped, so repoint them in Domo.`,
      exclude: excludeAction('dataflows', unrepointableDataflows, 'DataFlow'),
      key: 'unrepointable-dataflows',
      title:
        unrepointableDataflows.length === 1
          ? "1 DataFlow Can't Be Repointed"
          : `${unrepointableDataflows.length} DataFlows Can't Be Repointed`
    });
  }

  if (unrepointableDatasets.length > 0) {
    warnings.push({
      body: `${names(unrepointableDatasets)} already read ${targetLabel}, so repointing would leave them reading it twice. They'll be skipped, so update them in Domo.`,
      exclude: excludeAction('datasets', unrepointableDatasets, 'View'),
      key: 'unrepointable-datasets',
      title:
        unrepointableDatasets.length === 1
          ? "1 View Can't Be Repointed"
          : `${unrepointableDatasets.length} Views Can't Be Repointed`
    });
  }

  if (!isScanning && scanResult && appColumnCollisions.length > 0) {
    const columns = appColumnCollisions.flatMap((a) => a.collisions.map((c) => c.columnName)).join(', ');
    warnings.push({
      body: `${names(appColumnCollisions)} ${appColumnCollisions.length === 1 ? 'maps' : 'map'} two or more fields to the same target column (${columns}). The app reads each column only once, so only one of those fields keeps its data and the rest show up blank. Map them to distinct columns to avoid losing data.`,
      exclude: excludeAction('apps', appColumnCollisions, 'Pro-Code App'),
      key: 'app-collisions',
      title:
        appColumnCollisions.length === 1
          ? '1 Pro-Code App Would Lose Fields'
          : `${appColumnCollisions.length} Pro-Code Apps Would Lose Fields`
    });
  }

  if (warnings.length === 0) return null;

  return (
    <Disclosure className='space-0 w-full' id='warnings'>
      <Disclosure.Heading className='my-1 flex min-h-9 w-full flex-row items-center justify-between gap-2'>
        <Disclosure.Trigger
          aria-label='Toggle'
          className='flex w-full min-w-0 flex-1 basis-4/5 flex-row items-center gap-2 self-stretch'
          variant='tertiary'
        >
          <p className='min-w-0 truncate text-sm font-medium'>Warnings</p>
          <span aria-hidden='true' className='flex-1' />
          <div className='flex shrink-0 flex-row items-center gap-1'>
            <Chip color='warning' size='sm' variant='soft'>
              <Chip.Label>{warnings.length}</Chip.Label>
            </Chip>
          </div>
          <Disclosure.Indicator>
            <IconChevronDown />
          </Disclosure.Indicator>
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body>
          <div className='flex flex-col gap-2'>
            {warnings.map((w) => (
              <Alert className='w-full' key={w.key} status='warning' variant='transparent'>
                <Alert.Content>
                  <Alert.Title className='flex items-center gap-1'>
                    <AlertStatusIcon />
                    {w.title}
                  </Alert.Title>
                  <Alert.Description>{w.body}</Alert.Description>
                  {w.exclude && (
                    <ExcludeButton
                      ids={w.exclude.ids}
                      isDisabled={isExcludeDisabled}
                      label={w.exclude.label}
                      onExclude={onExclude}
                    />
                  )}
                </Alert.Content>
              </Alert>
            ))}
          </div>
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}

function excludeAction(typeKey, items, noun) {
  return {
    ids: items.map((item) => `${typeKey}:${item.id}`),
    label: items.length === 1 ? `Exclude This ${noun}` : `Exclude These ${noun}s`
  };
}
