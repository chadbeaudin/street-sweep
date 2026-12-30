/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { AreaRiddenDialog } from './AreaRiddenDialog';

test('says the area is ridden, and Escape closes it without reaching the map (#381)', () => {
    const onClose = jest.fn(), onMapKey = jest.fn();
    document.addEventListener('keydown', onMapKey);
    render(<AreaRiddenDialog onClose={onClose} />);
    expect(screen.getByRole('alertdialog')).toHaveTextContent('All trails and roads in this area have already been ridden.');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onMapKey).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    document.removeEventListener('keydown', onMapKey);
});
