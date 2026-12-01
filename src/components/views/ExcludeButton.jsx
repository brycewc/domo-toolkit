import { Button } from '@heroui/react';

import IconX from '@icons/x.svg?react';

export function ExcludeButton({ ids, isDisabled = false, label, onExclude }) {
  if (!onExclude || !ids?.length) return null;
  return (
    <Button className='mt-2' isDisabled={isDisabled} size='sm' variant='secondary' onPress={() => onExclude(ids)}>
      <IconX />
      {label}
    </Button>
  );
}
