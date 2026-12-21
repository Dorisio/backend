import type { FastifyRequest } from 'fastify';
import { ErrorCodes } from '../utils/errors';

/**
 * Internationalization layer for every user-facing string the API returns.
 *
 * English is both the source locale and the fallback: a message missing from
 * a catalog falls back to English at runtime, and because every catalog is
 * typed as `Record<MessageKey, string>` the compiler rejects a locale that
 * forgets a key in the first place.
 *
 * Locale resolution precedence:
 *   1. the authenticated user's stored language preference,
 *   2. the request's Accept-Language header (quality weights honoured),
 *   3. English.
 */
export const SUPPORTED_LOCALES = ['en', 'es', 'fr', 'pt', 'de', 'ja'] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'en';

export function isSupportedLocale(value: unknown): value is Locale {
  return (
    typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

const en = {
  // Generic error codes (keys are the stable public error codes).
  [ErrorCodes.VALIDATION_ERROR]: 'The request data is invalid',
  [ErrorCodes.BAD_REQUEST]: 'Bad request',
  [ErrorCodes.UNAUTHORIZED]: 'Authentication is required',
  [ErrorCodes.FORBIDDEN]: 'You do not have permission to perform this action',
  [ErrorCodes.NOT_FOUND]: 'The requested resource was not found',
  [ErrorCodes.CONFLICT]: 'The request conflicts with the current state of the resource',
  [ErrorCodes.RATE_LIMIT_EXCEEDED]: 'Too many requests, please try again later',
  [ErrorCodes.PAYLOAD_TOO_LARGE]: 'The request payload is too large',
  [ErrorCodes.INTERNAL_ERROR]: 'An unexpected error occurred',
  [ErrorCodes.DATABASE_ERROR]: 'A database error occurred',
  [ErrorCodes.DATABASE_UNAVAILABLE]: 'The service is temporarily unavailable',
  [ErrorCodes.EXTERNAL_SERVICE_ERROR]: 'An upstream service failed to process the request',
  [ErrorCodes.SERVICE_UNAVAILABLE]: 'The service is temporarily unavailable',
  [ErrorCodes.INSUFFICIENT_FUNDS]: 'Insufficient funds to complete the payment',
  [ErrorCodes.INVALID_CURRENCY]: 'The specified currency is not supported',
  [ErrorCodes.PAYMENT_DECLINED]: 'The payment was declined',
  [ErrorCodes.DUPLICATE_PAYMENT]: 'A payment with this reference already exists',
  [ErrorCodes.PAYMENT_NOT_FOUND]: 'The requested payment was not found',
  [ErrorCodes.PAYMENT_REQUIRED]: 'Insufficient funds to complete the payment',

  // Domain messages used by the core routes.
  'admin.role_required': 'This action requires the {role} role',
  'auth.email_already_registered': 'Email is already registered',
  'auth.refresh_token_invalid': 'Invalid or expired refresh token',
  'body.too_large': 'Request body exceeds the maximum allowed size',
  'settings.current_password_incorrect': 'Current password is incorrect',
  'settings.new_password_must_differ': 'New password must differ from the current password',
  'settings.passwords_do_not_match': 'Passwords do not match',
  'me.invalid_profile_update': 'Invalid profile update',
  'tips.invalid_request': 'Invalid tip request',
  'tips.creator_not_found': 'Creator not found',
  'tips.creator_frozen': 'Creator account is frozen',
  'tips.creator_no_wallet': 'Creator does not have a verified wallet',
  'tips.asset_not_supported': 'Asset is not supported',
  'tips.queue_failed': 'Tip was saved but the Stellar submission could not be queued',
  'tips.batch_size': 'Provide between 1 and {max} tips in "tips"',
  'tips.batch_invalid': 'Invalid tips in batch; no tips were created',
  'tips.idempotency_repeated': 'idempotencyKey is repeated within the batch',
  'tips.idempotency_conflict': 'An idempotencyKey was already used; no tips were created',
  'invoices.creator_not_found': 'Creator profile not found',
  'invoices.invalid_period': 'Invalid invoice ID format. Expected YYYY-MM.',
  'invoices.not_found_for_period': 'Invoice not found for this period',
  'developers.key_not_found': 'API key not found',
  'developers.usage_invalid_range': 'from and to must be valid YYYY-MM-DD dates with from on or before to',
  'developers.usage_range_too_long': 'The requested usage range cannot exceed {max} days',
  'tax.report_invalid_range': 'from and to must be valid YYYY-MM-DD dates with from on or before to',
  'tax.no_taxable_transactions': 'No taxable transactions found for this period',
  'tax.notification_title': 'Tax obligations for {from} to {to}',
  'tax.notification_body': 'Tax reports were generated for {count} jurisdiction(s). Total tax liability: {total} {currency}. Review them in your dashboard.',

  // Zod issue messages surfaced through validation `details`.
  'validation.old_password_required': 'oldPassword is required',
  'validation.confirm_password_required': 'confirmPassword is required',
  'validation.refresh_token_required': 'refreshToken is required',
  'validation.invalid_email': 'Invalid email address',
  'validation.name_characters': 'name may only contain letters, numbers and spaces',
  'validation.profile_fields_required': 'At least one of name, bio or avatar is required',
  'validation.key_name_required': 'name is required',
  'validation.key_name_length': 'name must be 1-100 characters',
  'validation.invalid_expires_at': 'expiresAt must be a valid ISO-8601 date',
  'validation.invalid_from_date': 'from must be a YYYY-MM-DD date',
  'validation.invalid_to_date': 'to must be a YYYY-MM-DD date',
  'validation.tax_country_invalid': 'taxCountry must be a 2-letter country code',
  'validation.tax_region_invalid': 'taxRegion must be 1-8 characters',
} as const;

export type MessageKey = keyof typeof en;

export type Catalog = Record<MessageKey, string>;

const es: Catalog = {
  [ErrorCodes.VALIDATION_ERROR]: 'Los datos de la solicitud no son válidos',
  [ErrorCodes.BAD_REQUEST]: 'Solicitud incorrecta',
  [ErrorCodes.UNAUTHORIZED]: 'Se requiere autenticación',
  [ErrorCodes.FORBIDDEN]: 'No tienes permiso para realizar esta acción',
  [ErrorCodes.NOT_FOUND]: 'No se encontró el recurso solicitado',
  [ErrorCodes.CONFLICT]: 'La solicitud entra en conflicto con el estado actual del recurso',
  [ErrorCodes.RATE_LIMIT_EXCEEDED]: 'Demasiadas solicitudes, inténtalo de nuevo más tarde',
  [ErrorCodes.PAYLOAD_TOO_LARGE]: 'El cuerpo de la solicitud es demasiado grande',
  [ErrorCodes.INTERNAL_ERROR]: 'Se produjo un error inesperado',
  [ErrorCodes.DATABASE_ERROR]: 'Se produjo un error en la base de datos',
  [ErrorCodes.DATABASE_UNAVAILABLE]: 'El servicio no está disponible temporalmente',
  [ErrorCodes.EXTERNAL_SERVICE_ERROR]: 'Un servicio externo no pudo procesar la solicitud',
  [ErrorCodes.SERVICE_UNAVAILABLE]: 'El servicio no está disponible temporalmente',
  [ErrorCodes.INSUFFICIENT_FUNDS]: 'Fondos insuficientes para completar el pago',
  [ErrorCodes.INVALID_CURRENCY]: 'La moneda especificada no está soportada',
  [ErrorCodes.PAYMENT_DECLINED]: 'El pago fue rechazado',
  [ErrorCodes.DUPLICATE_PAYMENT]: 'Ya existe un pago con esta referencia',
  [ErrorCodes.PAYMENT_NOT_FOUND]: 'No se encontró el pago solicitado',
  [ErrorCodes.PAYMENT_REQUIRED]: 'Fondos insuficientes para completar el pago',
  'admin.role_required': 'Esta acción requiere el rol {role}',
  'auth.email_already_registered': 'El correo electrónico ya está registrado',
  'auth.refresh_token_invalid': 'Token de actualización no válido o caducado',
  'body.too_large': 'El cuerpo de la solicitud supera el tamaño máximo permitido',
  'settings.current_password_incorrect': 'La contraseña actual es incorrecta',
  'settings.new_password_must_differ': 'La nueva contraseña debe ser distinta de la actual',
  'settings.passwords_do_not_match': 'Las contraseñas no coinciden',
  'me.invalid_profile_update': 'Actualización de perfil no válida',
  'tips.invalid_request': 'Solicitud de propina no válida',
  'tips.creator_not_found': 'No se encontró al creador',
  'tips.creator_frozen': 'La cuenta del creador está congelada',
  'tips.creator_no_wallet': 'El creador no tiene una billetera verificada',
  'tips.asset_not_supported': 'El activo no está soportado',
  'tips.queue_failed': 'La propina se guardó pero no se pudo encolar el envío a Stellar',
  'tips.batch_size': 'Proporcione entre 1 y {max} propinas en "tips"',
  'tips.batch_invalid': 'Propinas no válidas en el lote; no se creó ninguna propina',
  'tips.idempotency_repeated': 'La idempotencyKey se repite dentro del lote',
  'tips.idempotency_conflict': 'Una idempotencyKey ya se había utilizado; no se creó ninguna propina',
  'invoices.creator_not_found': 'No se encontró el perfil del creador',
  'invoices.invalid_period': 'Formato de ID de factura no válido. Se esperaba AAAA-MM.',
  'invoices.not_found_for_period': 'No se encontró una factura para este periodo',
  'developers.key_not_found': 'No se encontró la clave de API',
  'developers.usage_invalid_range': 'from y to deben ser fechas válidas YYYY-MM-DD y from debe ser anterior o igual a to',
  'developers.usage_range_too_long': 'El rango solicitado no puede superar {max} días',
  'validation.old_password_required': 'oldPassword es obligatorio',
  'validation.confirm_password_required': 'confirmPassword es obligatorio',
  'validation.refresh_token_required': 'refreshToken es obligatorio',
  'validation.invalid_email': 'Correo electrónico no válido',
  'validation.name_characters': 'name solo puede contener letras, números y espacios',
  'validation.profile_fields_required': 'Se requiere al menos uno de: name, bio o avatar',
  'validation.key_name_required': 'name es obligatorio',
  'validation.key_name_length': 'name debe tener entre 1 y 100 caracteres',
  'validation.invalid_expires_at': 'expiresAt debe ser una fecha ISO-8601 válida',
  'validation.invalid_from_date': 'from debe ser una fecha YYYY-MM-DD',
  'validation.invalid_to_date': 'to debe ser una fecha YYYY-MM-DD',
  'validation.tax_country_invalid': 'taxCountry debe ser un código de país de 2 letras',
  'validation.tax_region_invalid': 'taxRegion debe tener entre 1 y 8 caracteres',
  'tax.report_invalid_range': 'from y to deben ser fechas válidas YYYY-MM-DD y from debe ser anterior o igual a to',
  'tax.no_taxable_transactions': 'No se encontraron transacciones gravables para este periodo',
  'tax.notification_title': 'Obligaciones fiscales del {from} al {to}',
  'tax.notification_body': 'Se generaron informes fiscales para {count} jurisdicción(es). Impuesto total: {total} {currency}. Revísalos en tu panel.',
};

const fr: Catalog = {
  [ErrorCodes.VALIDATION_ERROR]: 'Les données de la requête sont invalides',
  [ErrorCodes.BAD_REQUEST]: 'Requête incorrecte',
  [ErrorCodes.UNAUTHORIZED]: 'Authentification requise',
  [ErrorCodes.FORBIDDEN]: "Vous n'êtes pas autorisé à effectuer cette action",
  [ErrorCodes.NOT_FOUND]: 'La ressource demandée est introuvable',
  [ErrorCodes.CONFLICT]: "La requête entre en conflit avec l'état actuel de la ressource",
  [ErrorCodes.RATE_LIMIT_EXCEEDED]: 'Trop de requêtes, veuillez réessayer plus tard',
  [ErrorCodes.PAYLOAD_TOO_LARGE]: 'La requête est trop volumineuse',
  [ErrorCodes.INTERNAL_ERROR]: "Une erreur inattendue s'est produite",
  [ErrorCodes.DATABASE_ERROR]: "Une erreur de base de données s'est produite",
  [ErrorCodes.DATABASE_UNAVAILABLE]: 'Le service est temporairement indisponible',
  [ErrorCodes.EXTERNAL_SERVICE_ERROR]: "Un service externe n'a pas pu traiter la requête",
  [ErrorCodes.SERVICE_UNAVAILABLE]: 'Le service est temporairement indisponible',
  [ErrorCodes.INSUFFICIENT_FUNDS]: 'Fonds insuffisants pour compléter le paiement',
  [ErrorCodes.INVALID_CURRENCY]: "La devise indiquée n'est pas prise en charge",
  [ErrorCodes.PAYMENT_DECLINED]: 'Le paiement a été refusé',
  [ErrorCodes.DUPLICATE_PAYMENT]: 'Un paiement avec cette référence existe déjà',
  [ErrorCodes.PAYMENT_NOT_FOUND]: 'Le paiement demandé est introuvable',
  [ErrorCodes.PAYMENT_REQUIRED]: 'Fonds insuffisants pour compléter le paiement',
  'admin.role_required': "Cette action nécessite le rôle {role}",
  'auth.email_already_registered': 'Cette adresse e-mail est déjà enregistrée',
  'auth.refresh_token_invalid': 'Jeton de rafraîchissement invalide ou expiré',
  'body.too_large': 'Le corps de la requête dépasse la taille maximale autorisée',
  'settings.current_password_incorrect': 'Le mot de passe actuel est incorrect',
  'settings.new_password_must_differ': 'Le nouveau mot de passe doit être différent du mot de passe actuel',
  'settings.passwords_do_not_match': 'Les mots de passe ne correspondent pas',
  'me.invalid_profile_update': 'Mise à jour du profil invalide',
  'tips.invalid_request': 'Requête de pourboire invalide',
  'tips.creator_not_found': 'Créateur introuvable',
  'tips.creator_frozen': 'Le compte du créateur est gelé',
  'tips.creator_no_wallet': "Le créateur n'a pas de portefeuille vérifié",
  'tips.asset_not_supported': "L'actif n'est pas pris en charge",
  'tips.queue_failed': 'Le pourboire a été enregistré mais la soumission Stellar n’a pas pu être mise en file d’attente',
  'tips.batch_size': 'Fournissez entre 1 et {max} pourboires dans "tips"',
  'tips.batch_invalid': "Pourboires invalides dans le lot ; aucun pourboire n'a été créé",
  'tips.idempotency_repeated': 'La clé idempotencyKey est répétée dans le lot',
  'tips.idempotency_conflict': "Une idempotencyKey a déjà été utilisée ; aucun pourboire n'a été créé",
  'invoices.creator_not_found': 'Profil de créateur introuvable',
  'invoices.invalid_period': "Format d'identifiant de facture invalide. Format attendu : AAAA-MM.",
  'invoices.not_found_for_period': 'Aucune facture trouvée pour cette période',
  'developers.key_not_found': 'Clé API introuvable',
  'developers.usage_invalid_range': 'from et to doivent être des dates YYYY-MM-DD valides, from devant précéder to',
  'developers.usage_range_too_long': 'La période demandée ne peut pas dépasser {max} jours',
  'validation.old_password_required': 'oldPassword est obligatoire',
  'validation.confirm_password_required': 'confirmPassword est obligatoire',
  'validation.refresh_token_required': 'refreshToken est obligatoire',
  'validation.invalid_email': 'Adresse e-mail invalide',
  'validation.name_characters': 'name ne peut contenir que des lettres, des chiffres et des espaces',
  'validation.profile_fields_required': 'Au moins un champ parmi name, bio ou avatar est requis',
  'validation.key_name_required': 'name est obligatoire',
  'validation.key_name_length': 'name doit comporter entre 1 et 100 caractères',
  'validation.invalid_expires_at': 'expiresAt doit être une date ISO-8601 valide',
  'validation.invalid_from_date': 'from doit être une date YYYY-MM-DD',
  'validation.invalid_to_date': 'to doit être une date YYYY-MM-DD',
  'validation.tax_country_invalid': 'taxCountry doit être un code pays à 2 lettres',
  'validation.tax_region_invalid': 'taxRegion doit comporter entre 1 et 8 caractères',
  'tax.report_invalid_range': 'from et to doivent être des dates YYYY-MM-DD valides, from devant précéder to',
  'tax.no_taxable_transactions': 'Aucune transaction imposable trouvée pour cette période',
  'tax.notification_title': 'Obligations fiscales du {from} au {to}',
  'tax.notification_body': 'Des rapports fiscaux ont été générés pour {count} juridiction(s). Taxe totale : {total} {currency}. Consultez-les dans votre tableau de bord.',
};

const pt: Catalog = {
  [ErrorCodes.VALIDATION_ERROR]: 'Os dados da requisição são inválidos',
  [ErrorCodes.BAD_REQUEST]: 'Requisição inválida',
  [ErrorCodes.UNAUTHORIZED]: 'Autenticação necessária',
  [ErrorCodes.FORBIDDEN]: 'Você não tem permissão para executar esta ação',
  [ErrorCodes.NOT_FOUND]: 'O recurso solicitado não foi encontrado',
  [ErrorCodes.CONFLICT]: 'A requisição conflita com o estado atual do recurso',
  [ErrorCodes.RATE_LIMIT_EXCEEDED]: 'Muitas requisições, tente novamente mais tarde',
  [ErrorCodes.PAYLOAD_TOO_LARGE]: 'O corpo da requisição é muito grande',
  [ErrorCodes.INTERNAL_ERROR]: 'Ocorreu um erro inesperado',
  [ErrorCodes.DATABASE_ERROR]: 'Ocorreu um erro no banco de dados',
  [ErrorCodes.DATABASE_UNAVAILABLE]: 'O serviço está temporariamente indisponível',
  [ErrorCodes.EXTERNAL_SERVICE_ERROR]: 'Um serviço externo falhou ao processar a requisição',
  [ErrorCodes.SERVICE_UNAVAILABLE]: 'O serviço está temporariamente indisponível',
  [ErrorCodes.INSUFFICIENT_FUNDS]: 'Fundos insuficientes para completar o pagamento',
  [ErrorCodes.INVALID_CURRENCY]: 'A moeda especificada não é suportada',
  [ErrorCodes.PAYMENT_DECLINED]: 'O pagamento foi recusado',
  [ErrorCodes.DUPLICATE_PAYMENT]: 'Já existe um pagamento com esta referência',
  [ErrorCodes.PAYMENT_NOT_FOUND]: 'O pagamento solicitado não foi encontrado',
  [ErrorCodes.PAYMENT_REQUIRED]: 'Fundos insuficientes para completar o pagamento',
  'admin.role_required': 'Esta ação requer o papel {role}',
  'auth.email_already_registered': 'O e-mail já está registrado',
  'auth.refresh_token_invalid': 'Token de atualização inválido ou expirado',
  'body.too_large': 'O corpo da requisição excede o tamanho máximo permitido',
  'settings.current_password_incorrect': 'A senha atual está incorreta',
  'settings.new_password_must_differ': 'A nova senha deve ser diferente da senha atual',
  'settings.passwords_do_not_match': 'As senhas não coincidem',
  'me.invalid_profile_update': 'Atualização de perfil inválida',
  'tips.invalid_request': 'Requisição de gorjeta inválida',
  'tips.creator_not_found': 'Criador não encontrado',
  'tips.creator_frozen': 'A conta do criador está congelada',
  'tips.creator_no_wallet': 'O criador não possui uma carteira verificada',
  'tips.asset_not_supported': 'O ativo não é suportado',
  'tips.queue_failed': 'A gorjeta foi salva, mas o envio ao Stellar não pôde ser enfileirado',
  'tips.batch_size': 'Forneça entre 1 e {max} gorjetas em "tips"',
  'tips.batch_invalid': 'Gorjetas inválidas no lote; nenhuma gorjeta foi criada',
  'tips.idempotency_repeated': 'A idempotencyKey está repetida dentro do lote',
  'tips.idempotency_conflict': 'Uma idempotencyKey já foi utilizada; nenhuma gorjeta foi criada',
  'invoices.creator_not_found': 'Perfil do criador não encontrado',
  'invoices.invalid_period': 'Formato de ID de fatura inválido. Esperado AAAA-MM.',
  'invoices.not_found_for_period': 'Nenhuma fatura encontrada para este período',
  'developers.key_not_found': 'Chave de API não encontrada',
  'developers.usage_invalid_range': 'from e to devem ser datas YYYY-MM-DD válidas, com from anterior ou igual a to',
  'developers.usage_range_too_long': 'O intervalo solicitado não pode exceder {max} dias',
  'validation.old_password_required': 'oldPassword é obrigatório',
  'validation.confirm_password_required': 'confirmPassword é obrigatório',
  'validation.refresh_token_required': 'refreshToken é obrigatório',
  'validation.invalid_email': 'Endereço de e-mail inválido',
  'validation.name_characters': 'name só pode conter letras, números e espaços',
  'validation.profile_fields_required': 'Pelo menos um de name, bio ou avatar é obrigatório',
  'validation.key_name_required': 'name é obrigatório',
  'validation.key_name_length': 'name deve ter entre 1 e 100 caracteres',
  'validation.invalid_expires_at': 'expiresAt deve ser uma data ISO-8601 válida',
  'validation.invalid_from_date': 'from deve ser uma data YYYY-MM-DD',
  'validation.invalid_to_date': 'to deve ser uma data YYYY-MM-DD',
  'validation.tax_country_invalid': 'taxCountry deve ser um código de país de 2 letras',
  'validation.tax_region_invalid': 'taxRegion deve ter entre 1 e 8 caracteres',
  'tax.report_invalid_range': 'from e to devem ser datas YYYY-MM-DD válidas, com from anterior ou igual a to',
  'tax.no_taxable_transactions': 'Nenhuma transação tributável encontrada para este período',
  'tax.notification_title': 'Obrigações fiscais de {from} a {to}',
  'tax.notification_body': 'Relatórios fiscais foram gerados para {count} jurisdição(ões). Imposto total: {total} {currency}. Revise-os no seu painel.',
};

const de: Catalog = {
  [ErrorCodes.VALIDATION_ERROR]: 'Die Anfragedaten sind ungültig',
  [ErrorCodes.BAD_REQUEST]: 'Ungültige Anfrage',
  [ErrorCodes.UNAUTHORIZED]: 'Authentifizierung erforderlich',
  [ErrorCodes.FORBIDDEN]: 'Sie sind nicht berechtigt, diese Aktion auszuführen',
  [ErrorCodes.NOT_FOUND]: 'Die angeforderte Ressource wurde nicht gefunden',
  [ErrorCodes.CONFLICT]: 'Die Anfrage steht im Konflikt mit dem aktuellen Zustand der Ressource',
  [ErrorCodes.RATE_LIMIT_EXCEEDED]: 'Zu viele Anfragen, bitte versuchen Sie es später erneut',
  [ErrorCodes.PAYLOAD_TOO_LARGE]: 'Der Anfragekörper ist zu groß',
  [ErrorCodes.INTERNAL_ERROR]: 'Ein unerwarteter Fehler ist aufgetreten',
  [ErrorCodes.DATABASE_ERROR]: 'Ein Datenbankfehler ist aufgetreten',
  [ErrorCodes.DATABASE_UNAVAILABLE]: 'Der Dienst ist vorübergehend nicht verfügbar',
  [ErrorCodes.EXTERNAL_SERVICE_ERROR]: 'Ein vorgelagerter Dienst konnte die Anfrage nicht verarbeiten',
  [ErrorCodes.SERVICE_UNAVAILABLE]: 'Der Dienst ist vorübergehend nicht verfügbar',
  [ErrorCodes.INSUFFICIENT_FUNDS]: 'Nicht genügend Guthaben, um die Zahlung abzuschließen',
  [ErrorCodes.INVALID_CURRENCY]: 'Die angegebene Währung wird nicht unterstützt',
  [ErrorCodes.PAYMENT_DECLINED]: 'Die Zahlung wurde abgelehnt',
  [ErrorCodes.DUPLICATE_PAYMENT]: 'Eine Zahlung mit dieser Referenz existiert bereits',
  [ErrorCodes.PAYMENT_NOT_FOUND]: 'Die angeforderte Zahlung wurde nicht gefunden',
  [ErrorCodes.PAYMENT_REQUIRED]: 'Nicht genügend Guthaben, um die Zahlung abzuschließen',
  'admin.role_required': 'Diese Aktion erfordert die Rolle {role}',
  'auth.email_already_registered': 'Diese E-Mail-Adresse ist bereits registriert',
  'auth.refresh_token_invalid': 'Ungültiges oder abgelaufenes Aktualisierungstoken',
  'body.too_large': 'Der Anfragekörper überschreitet die maximal zulässige Größe',
  'settings.current_password_incorrect': 'Das aktuelle Passwort ist falsch',
  'settings.new_password_must_differ': 'Das neue Passwort muss sich vom aktuellen Passwort unterscheiden',
  'settings.passwords_do_not_match': 'Die Passwörter stimmen nicht überein',
  'me.invalid_profile_update': 'Ungültige Profilaktualisierung',
  'tips.invalid_request': 'Ungültige Trinkgeldanfrage',
  'tips.creator_not_found': 'Ersteller nicht gefunden',
  'tips.creator_frozen': 'Das Konto des Erstellers ist eingefroren',
  'tips.creator_no_wallet': 'Der Ersteller hat kein verifiziertes Wallet',
  'tips.asset_not_supported': 'Das Asset wird nicht unterstützt',
  'tips.queue_failed': 'Das Trinkgeld wurde gespeichert, aber die Stellar-Übermittlung konnte nicht in die Warteschlange gestellt werden',
  'tips.batch_size': 'Übermitteln Sie zwischen 1 und {max} Trinkgelder in "tips"',
  'tips.batch_invalid': 'Ungültige Trinkgelder im Stapel; es wurden keine Trinkgelder erstellt',
  'tips.idempotency_repeated': 'Die idempotencyKey wird innerhalb des Stapels wiederholt',
  'tips.idempotency_conflict': 'Eine idempotencyKey wurde bereits verwendet; es wurden keine Trinkgelder erstellt',
  'invoices.creator_not_found': 'Erstellerprofil nicht gefunden',
  'invoices.invalid_period': 'Ungültiges Rechnungs-ID-Format. Erwartet wird JJJJ-MM.',
  'invoices.not_found_for_period': 'Für diesen Zeitraum wurde keine Rechnung gefunden',
  'developers.key_not_found': 'API-Schlüssel nicht gefunden',
  'developers.usage_invalid_range': 'from und to müssen gültige Daten im Format JJJJ-MM-TT sein, wobei from vor oder gleich to liegen muss',
  'developers.usage_range_too_long': 'Der angeforderte Zeitraum darf {max} Tage nicht überschreiten',
  'validation.old_password_required': 'oldPassword ist erforderlich',
  'validation.confirm_password_required': 'confirmPassword ist erforderlich',
  'validation.refresh_token_required': 'refreshToken ist erforderlich',
  'validation.invalid_email': 'Ungültige E-Mail-Adresse',
  'validation.name_characters': 'name darf nur Buchstaben, Zahlen und Leerzeichen enthalten',
  'validation.profile_fields_required': 'Mindestens eines der Felder name, bio oder avatar ist erforderlich',
  'validation.key_name_required': 'name ist erforderlich',
  'validation.key_name_length': 'name muss 1 bis 100 Zeichen lang sein',
  'validation.invalid_expires_at': 'expiresAt muss ein gültiges ISO-8601-Datum sein',
  'validation.invalid_from_date': 'from muss ein Datum im Format JJJJ-MM-TT sein',
  'validation.invalid_to_date': 'to muss ein Datum im Format JJJJ-MM-TT sein',
  'validation.tax_country_invalid': 'taxCountry muss ein zweibuchstabiger Ländercode sein',
  'validation.tax_region_invalid': 'taxRegion muss 1 bis 8 Zeichen lang sein',
  'tax.report_invalid_range': 'from und to müssen gültige Daten im Format JJJJ-MM-TT sein, wobei from vor oder gleich to liegen muss',
  'tax.no_taxable_transactions': 'Für diesen Zeitraum wurden keine steuerpflichtigen Transaktionen gefunden',
  'tax.notification_title': 'Steuerpflichten für {from} bis {to}',
  'tax.notification_body': 'Für {count} Zuständigkeit(en) wurden Steuerberichte erstellt. Gesamtsteuerlast: {total} {currency}. Prüfen Sie sie in Ihrem Dashboard.',
};

const ja: Catalog = {
  [ErrorCodes.VALIDATION_ERROR]: 'リクエストデータが無効です',
  [ErrorCodes.BAD_REQUEST]: '不正なリクエストです',
  [ErrorCodes.UNAUTHORIZED]: '認証が必要です',
  [ErrorCodes.FORBIDDEN]: 'この操作を実行する権限がありません',
  [ErrorCodes.NOT_FOUND]: '要求されたリソースが見つかりません',
  [ErrorCodes.CONFLICT]: 'リクエストはリソースの現在の状態と競合しています',
  [ErrorCodes.RATE_LIMIT_EXCEEDED]: 'リクエストが多すぎます。後でもう一度お試しください',
  [ErrorCodes.PAYLOAD_TOO_LARGE]: 'リクエストのペイロードが大きすぎます',
  [ErrorCodes.INTERNAL_ERROR]: '予期しないエラーが発生しました',
  [ErrorCodes.DATABASE_ERROR]: 'データベースエラーが発生しました',
  [ErrorCodes.DATABASE_UNAVAILABLE]: 'サービスが一時的に利用できません',
  [ErrorCodes.EXTERNAL_SERVICE_ERROR]: '上流のサービスがリクエストを処理できませんでした',
  [ErrorCodes.SERVICE_UNAVAILABLE]: 'サービスが一時的に利用できません',
  [ErrorCodes.INSUFFICIENT_FUNDS]: '支払いを完了するための残高が不足しています',
  [ErrorCodes.INVALID_CURRENCY]: '指定された通貨はサポートされていません',
  [ErrorCodes.PAYMENT_DECLINED]: '支払いが拒否されました',
  [ErrorCodes.DUPLICATE_PAYMENT]: 'この参照番号の支払いは既に存在します',
  [ErrorCodes.PAYMENT_NOT_FOUND]: '要求された支払いが見つかりません',
  [ErrorCodes.PAYMENT_REQUIRED]: '支払いを完了するための残高が不足しています',
  'admin.role_required': 'この操作には {role} ロールが必要です',
  'auth.email_already_registered': 'このメールアドレスは既に登録されています',
  'auth.refresh_token_invalid': 'リフレッシュトークンが無効または期限切れです',
  'body.too_large': 'リクエスト本文が最大許容サイズを超えています',
  'settings.current_password_incorrect': '現在のパスワードが正しくありません',
  'settings.new_password_must_differ': '新しいパスワードは現在のパスワードと異なる必要があります',
  'settings.passwords_do_not_match': 'パスワードが一致しません',
  'me.invalid_profile_update': 'プロフィールの更新内容が無効です',
  'tips.invalid_request': 'チップのリクエストが無効です',
  'tips.creator_not_found': 'クリエイターが見つかりません',
  'tips.creator_frozen': 'クリエイターのアカウントは凍結されています',
  'tips.creator_no_wallet': 'クリエイターには確認済みのウォレットがありません',
  'tips.asset_not_supported': 'このアセットはサポートされていません',
  'tips.queue_failed': 'チップは保存されましたが、Stellar への送信をキューに入れられませんでした',
  'tips.batch_size': '"tips" に 1 から {max} 件のチップを指定してください',
  'tips.batch_invalid': 'バッチ内に無効なチップがありました。チップは作成されていません',
  'tips.idempotency_repeated': 'idempotencyKey がバッチ内で重複しています',
  'tips.idempotency_conflict': 'idempotencyKey は既に使用されていました。チップは作成されていません',
  'invoices.creator_not_found': 'クリエイターのプロフィールが見つかりません',
  'invoices.invalid_period': '請求書IDの形式が無効です。YYYY-MM が期待されます。',
  'invoices.not_found_for_period': 'この期間の請求書は見つかりません',
  'developers.key_not_found': 'APIキーが見つかりません',
  'developers.usage_invalid_range': 'from と to は有効な YYYY-MM-DD 形式の日付で、from は to 以前である必要があります',
  'developers.usage_range_too_long': '要求された期間は {max} 日を超えることはできません',
  'validation.old_password_required': 'oldPassword は必須です',
  'validation.confirm_password_required': 'confirmPassword は必須です',
  'validation.refresh_token_required': 'refreshToken は必須です',
  'validation.invalid_email': '無効なメールアドレスです',
  'validation.name_characters': 'name は英数字とスペースのみ使用できます',
  'validation.profile_fields_required': 'name、bio、avatar のうち少なくとも1つが必要です',
  'validation.key_name_required': 'name は必須です',
  'validation.key_name_length': 'name は1〜100文字である必要があります',
  'validation.invalid_expires_at': 'expiresAt は有効な ISO-8601 形式の日付である必要があります',
  'validation.invalid_from_date': 'from は YYYY-MM-DD 形式の日付である必要があります',
  'validation.invalid_to_date': 'to は YYYY-MM-DD 形式の日付である必要があります',
  'validation.tax_country_invalid': 'taxCountry は2文字の国コードである必要があります',
  'validation.tax_region_invalid': 'taxRegion は1〜8文字である必要があります',
  'tax.report_invalid_range': 'from と to は有効な YYYY-MM-DD 形式の日付で、from は to 以前である必要があります',
  'tax.no_taxable_transactions': 'この期間には課税対象の取引が見つかりませんでした',
  'tax.notification_title': '{from} から {to} までの税務義務',
  'tax.notification_body': '{count} の管轄区域について税務レポートが生成されました。合計税額: {total} {currency}。ダッシュボードでご確認ください。',
};

const CATALOGS: Record<Locale, Catalog> = { en, es, fr, pt, de, ja };

export function getCatalog(locale: Locale): Catalog {
  return CATALOGS[locale] ?? CATALOGS[DEFAULT_LOCALE];
}

export interface TranslateParams {
  [key: string]: string | number | undefined;
}

/**
 * Returns the localized message for `key`, interpolating `{name}` placeholders
 * from `params`. Unknown keys fall back to English and, as a last resort, to
 * the key itself so a missing entry is always observable instead of silent.
 */
export function translate(locale: Locale, key: MessageKey, params?: TranslateParams): string {
  const catalog = getCatalog(locale);
  const template = catalog[key] || CATALOGS[DEFAULT_LOCALE][key] || String(key);
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/**
 * Maps the English Zod issue messages the schemas use onto translation keys so
 * validation details can be localized. Unknown messages are returned unchanged.
 */
const VALIDATION_MESSAGE_KEYS: Record<string, MessageKey> = {
  'Passwords do not match': 'settings.passwords_do_not_match',
  'oldPassword is required': 'validation.old_password_required',
  'confirmPassword is required': 'validation.confirm_password_required',
  'refreshToken is required': 'validation.refresh_token_required',
  'Invalid email address': 'validation.invalid_email',
  'name may only contain letters, numbers and spaces': 'validation.name_characters',
  'At least one of name, bio or avatar is required': 'validation.profile_fields_required',
  'name is required': 'validation.key_name_required',
  'name must be 1-100 characters': 'validation.key_name_length',
  'expiresAt must be a valid ISO-8601 date': 'validation.invalid_expires_at',
  'from must be a YYYY-MM-DD date': 'validation.invalid_from_date',
  'to must be a YYYY-MM-DD date': 'validation.invalid_to_date',
  'taxCountry must be a 2-letter country code': 'validation.tax_country_invalid',
  'taxRegion must be 1-8 characters': 'validation.tax_region_invalid',
};

export function translateValidationMessage(locale: Locale, message: string): string {
  const key = VALIDATION_MESSAGE_KEYS[message];
  return key ? translate(locale, key) : message;
}

/**
 * Resolves a locale from an Accept-Language header, honouring quality weights.
 * Falls back to English when the header is missing or unsupported.
 */
export function resolveLocale(acceptLanguage?: string | string[] | null): Locale {
  if (!acceptLanguage) {
    return DEFAULT_LOCALE;
  }

  const header = Array.isArray(acceptLanguage) ? acceptLanguage.join(',') : acceptLanguage;

  const candidates = header
    .split(',')
    .map((part) => {
      const [tag, ...params] = part.trim().split(';');
      const qParam = params.find((p) => p.trim().startsWith('q='));
      const q = qParam ? Number.parseFloat(qParam.split('=')[1]) : 1;
      return { tag: tag.trim().toLowerCase(), q: Number.isFinite(q) ? q : 1 };
    })
    .filter((c) => c.tag.length > 0)
    .sort((a, b) => b.q - a.q);

  for (const { tag } of candidates) {
    // Match exact tag, then the primary subtag (e.g. `pt-BR` -> `pt`).
    const primary = tag.split('-')[0];
    if ((SUPPORTED_LOCALES as readonly string[]).includes(tag)) {
      return tag as Locale;
    }
    if ((SUPPORTED_LOCALES as readonly string[]).includes(primary)) {
      return primary as Locale;
    }
  }

  return DEFAULT_LOCALE;
}

function normalizeLanguagePreference(userLanguage?: string | null): Locale | null {
  if (!userLanguage) return null;
  const normalized = userLanguage.trim().toLowerCase();
  if ((SUPPORTED_LOCALES as readonly string[]).includes(normalized)) {
    return normalized as Locale;
  }
  const primary = normalized.split('-')[0];
  if ((SUPPORTED_LOCALES as readonly string[]).includes(primary)) {
    return primary as Locale;
  }
  return null;
}

/**
 * Resolves the locale for a response: the user's stored preference wins, then
 * the Accept-Language header, then English.
 */
export function resolveRequestLocale(
  userLanguage?: string | null,
  acceptLanguage?: string | string[] | null
): Locale {
  return (
    normalizeLanguagePreference(userLanguage) ?? resolveLocale(acceptLanguage) ?? DEFAULT_LOCALE
  );
}

/** Resolves the locale for a request, honouring the caller's stored preference. */
export function requestLocale(
  request: FastifyRequest,
  userLanguage?: string | null
): Locale {
  return resolveRequestLocale(userLanguage, request.headers['accept-language']);
}

/**
 * Returns a localized message for an error `code`, or the provided fallback
 * when the code is not part of the catalog (domain specific messages keep
 * their original wording).
 */
export function translateError(
  code: string,
  locale: Locale,
  fallback?: string
): string | undefined {
  const catalog = getCatalog(locale);
  const translated = (catalog as Record<string, string | undefined>)[code];
  return translated ?? fallback;
}
