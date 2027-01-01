/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { AreaRiddenDialog } from './AreaRiddenDialog';

test('says the area is ridden, and Escape closes it (#381)', () => {
    const onClose = jest.fn();
    render(<AreaRiddenDialog onClose={onClose} />);
    expect(screen.getByRole('alertdialog')).toHaveTextContent('All trails and roads in this area have already been ridden.');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(onClose).toHaveBeenCalledTimes(2);
});
