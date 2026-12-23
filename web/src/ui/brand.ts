/** The product's name, from the one place that holds it (brand.json). Never write the name anywhere else in web/. */
import brand from './brand.json' with { type: 'json' };

/** The service name (shown in the wordmark and in sentences). */
export const PRODUCT_NAME: string = brand.name;
/** What the live meeting board is called to people ("the live minutes board"). */
export const BOARD_NAME: string = brand.boardName;
/** The same, in the English version of the board. */
export const BOARD_NAME_EN: string = brand.boardNameEn;
