export const graphqlEntities = `
scalar JSON
scalar DateTime

type PictureUrl {
    id: ID!
    name: String!
    url: String!
}

type UserWeight {
    id: ID!
    weight: Float!
    date: String!
    user: UserResumeResponse!
}

type TrainingTask {  
    id: ID!
    content: String!
    user: User
    date: String
    repeat: Boolean!
}

type Article {
    id: ID!
    publishedAt: String!
    title: String!
    description: String!
    link: String!
    image: String!
}

type Product {
    id: ID!
    name: String!
    description: String!
    price: Float!
    pictures: [PictureUrl]
}

type Promotion {
    id: ID!
    title: String!
    description: String!
    discountTag: String!
    originalPrice: Float!
    newPrice: Float!
    expiresAt: String!
    accentColor: String
    isHero: Boolean!
    isActive: Boolean!
    created_at: String!
    updated_at: String!
}

type Company {
    id: ID!
    name: String!
    code: String
    phoneNumber: String!
    email: String!
    address: String!
    logo: PictureUrl
    pictures: [PictureUrl]
    scheduleOptions: ScheduleOptions
    companyConfig: CompanyConfig
    amIPending: Boolean
}

type User {
    id: ID!
    name: String
    surname: String
    email: String!
    pictureUrl: PictureUrl
    nickname: String!
    isActive: Boolean
    isBlocked: Boolean
    blockedAt: DateTime
    churnedAt: DateTime
    birthDate: DateTime
    schedules: [Schedule]
    userWeights: [UserWeight]
    phoneNumber: String
    isVerified: Boolean
    companies: [Company]
    contextRole: UserRoleEnum
    isSuperAdmin: Boolean
    activeCompanyId: ID
    isPending: Boolean
    """
    Auth payload (login / getMe).

    La verdad es **subscriptions**: una entrada por Subscription vigente del
    miembro en la empresa activa, con sus propios { id, planId, planName,
    status, endDate, cancelAtPeriodEnd, remainingCredits, creditsTotal }.
    remainingCredits y creditsTotal son null si esa suscripcion es ilimitada.
    Los creditos se leen **por suscripcion**: un remainingCredits global no
    significa nada cuando el miembro sostiene dos Session Packs.

    hasActive (el conjunto no esta vacio) y subscriptionState (agregado sobre
    todo el conjunto) siguen siendo escalares y no estan deprecados.

    DEPRECADOS: planName, status, isInTrial, trialEndsAt, startDate, endDate,
    cancelAtPeriodEnd, renewsAt, remainingCredits y creditsTotal son una vista
    singular del conjunto, conservada para apps antiguas. Resuelven de forma
    determinista y estable: gana la vigente ilimitada y, en empate o si ninguna
    lo es, la de periodo mas lejano — de modo que comprar un Session Pack no
    cambia lo que muestran. No usarlos para decidir nada: leer subscriptions.
    Ver ADR 0006.
    """
    subscription: JSON
    permissions: [String]
}

type Schedule {
    id: ID!
    description: String
    title: String!
    age: Int
    users: [User]
    waitListUsers: [User]
    created_at: String!
    updated_at: String!
    startDate: DateTime!
    endDate: DateTime!
    maxUsers: Int!
    admin: User!
    state: ScheduleState!
    type: ScheduleType!
    """Restricted Schedule: planes que admite este schedule. Lista vacia = sin restriccion (abierto a todo el mundo)."""
    allowedPlans: [Plan!]!
    """Derivado **por llamante**: si el llamante puede ocupar una plaza en lo que respecta a la restriccion de planes, y por que no. canRegister false tambien impide apuntarse a la lista de espera: no se espera por una plaza que no se podria ocupar. Alcance limitado a esa regla: no absorbe aforo, creditos ni ventana de reserva. No cacheable entre usuarios."""
    planAccess: SchedulePlanAccess!
}

"""Resultado por llamante del gate de Restricted Schedule. reason es null cuando canRegister es true. requiredPlans esta vacio en un schedule sin restriccion."""
type SchedulePlanAccess {
    canRegister: Boolean!
    reason: SchedulePlanAccessReason
    requiredPlans: [Plan!]!
}

type ScheduleResume {
    id: ID!
    startDate: DateTime!
    maxUsers: Int!
    state: ScheduleState!
    ocupancy: Int!
}

type ScheduleProgrammed {
    id: ID!
    title: String!
    created_at: String!
    updated_at: String!
    daysOfWeek: [Int]
    startHour: String!
    endHour: String!
    maxUsers: Int!
    admin: User!
    description: String
    age: Int
    type: ScheduleType
    allowedPlans: [Plan!]!
}
    
type ScheduleOptions {
    id: ID!
    maxActiveReservations: Int!
    maxAdvanceBookingDays: Int!
    sameDayBookingAllowed: Boolean!
    fullOpenHours: Int!
    bookingCutoffMinutes: Int!
    minBookingsRequired: Int!
    quotaWarningThresholds: [Int]!
}

type CompanyConfig {
    pollsEnabled: Boolean!
    productsEnabled: Boolean!
    chatEnabled: Boolean!
    trainingEnabled: Boolean!
}

type Poll {
    id: ID!
    created_at: String!
    updated_at: String!
    endDate: String!
    title: String!
    options: [String]!
    admin: User!
    pollVotes: [PollVote]
}

type PollVote {
    poll: IdResponse!
    user: User!
    optionSelected: String!
}

type Rating {
    id: ID!
    created_at: String!
    updated_at: String!
    score: Int!
    comment: String
    user: User!
}

type Message {
    id: ID!
    created_at: String!
    text: String!
    isFixed: Boolean
    fixedEndDate: String
    fixedAdmin: UserResumeResponse
    sender: UserResumeResponse!
    receiver: UserResumeResponse
    isForumMessage: Boolean!
}

type Conversation {
    otherUserId: ID
    messages: [Message]
}

# ── BILLING ──────────────────────────────────────────────────────────

"""
Perfil de facturación de un usuario.
"""
type Customer {
    id: ID!
    created_at: String!
    updated_at: String!
    user: User
    isActive: Boolean!
    defaultCurrency: Currency!
    paymentMethods: [PaymentMethod]
}

"""
Método de pago almacenado (card-on-file).
El token de la tarjeta lo gestiona el procesador externo (Stripe).
Nunca se exponen datos sensibles de la tarjeta.
"""
type PaymentMethod {
    id: ID!
    created_at: String!
    customer: Customer!
    type: PaymentMethodType!
    status: PaymentMethodStatus!
    brand: String
    last4: String
    expiryMonth: Int
    expiryYear: Int
    fingerprint: String
    country: String
    isDefault: Boolean!
    displayName: String
    isExpired: Boolean
    metadata: JSON
}

type Plan {
    id: ID!
    created_at: String!
    updated_at: String!
    name: String!
    description: String
    amount: Float!
    currency: Currency!
    interval: PlanInterval!
    intervalCount: Int!
    trialPeriodDays: Int
    """Session Pack (Bono): nº de créditos de sesión del plan. null = ilimitado (plan temporal clásico). Un pack nunca tiene trial ni se auto-renueva."""
    sessionCount: Int
    status: PlanStatus!
    isActive: Boolean!
    features: [String]
    subscriptions: [Subscription]
    metadata: JSON
    """Restricted Schedule: cuantos horarios exigen este plan. Informativo — archivar el plan nunca se bloquea por esto ni retira la restriccion (ADR 0005); sirve para avisar al administrador antes de que confirme."""
    requiredBySchedules: PlanScheduleRequirement!
    """No pertenece a ninguna empresa: es el que da a un gimnasio sus permisos de administracion. A diferencia de un External Plan de un gimnasio, su suscripcion solo se cierra al acabar el periodo si tiene cancelAtPeriodEnd, asi que ahi deshacer la cancelacion si tiene efecto."""
    isGlobal: Boolean!
}

"""Horarios que exigen un plan. scheduleCount cuenta solo los horarios futuros no cancelados; scheduleProgrammedCount, las plantillas semanales que seguirian sembrando la restriccion."""
type PlanScheduleRequirement {
    scheduleCount: Int!
    scheduleProgrammedCount: Int!
    total: Int!
}

"""
Suscripción de un usuario a un plan.
nextBillingDate y failedPaymentAttempts controlan el ciclo de cobro propio.
"""
type Subscription {
    id: ID!
    created_at: DateTime!
    updated_at: DateTime!
    user: User!
    customer: Customer!
    plan: Plan!
    defaultPaymentMethod: PaymentMethod
    status: SubscriptionStatus!
    currentPeriodStart: DateTime
    currentPeriodEnd: DateTime
    trialStart: DateTime
    trialEnd: DateTime
    canceledAt: DateTime
    cancelAtPeriodEnd: Boolean
    endedAt: DateTime
    """Por qué terminó. null mientras no esté canceled."""
    closingReason: SubscriptionClosingReason
    quantity: Int
    nextBillingDate: DateTime
    failedPaymentAttempts: Int!
    isActive: Boolean
    isInTrial: Boolean
    isPastDue: Boolean
    daysUntilRenewal: Int
    """Snapshot de Plan.sessionCount al crear la suscripción. null = ilimitado."""
    creditsTotal: Int
    """Créditos de sesión consumidos."""
    creditsUsed: Int!
    """creditsTotal − creditsUsed (derivado). null = ilimitado."""
    remainingCredits: Int
    metadata: JSON
    transactions: [Transaction]
    """Subscription Periods, del más antiguo al más reciente. Incluye el que aún no ha empezado."""
    periods: [SubscriptionPeriod!]!
    """Cuántos periodos han empezado ya."""
    periodCount: Int!
    """
    Periodo de una Renewal que aún no ha empezado; como máximo uno. El acceso
    dura hasta su periodEnd: currentPeriodEnd sigue siendo el fin del periodo en
    curso. null en una Suscripción Futura, cuyo periodo ya dicen sus fechas.
    """
    scheduledPeriod: SubscriptionPeriod
}

"""
Un tramo de acceso concedido a una suscripción: el alta, una renovación o un
inicio retroactivo. Ver ADR 0007.
"""
type SubscriptionPeriod {
    id: ID!
    periodStart: DateTime!
    periodEnd: DateTime!
    """
    Fin que recupera si se anula o sustituye lo programado tras un Trim. En el
    periodo en curso es la X contra la que se juzga otra fecha. null si no se ha
    recortado.
    """
    originalEnd: DateTime
    origin: SubscriptionPeriodOrigin!
    """Reference Price en céntimos al concederlo. Solo en External Plans; es orientativo, no dinero cobrado."""
    referencePrice: Float
    """Factura que lo pagó. Solo en planes cobrados por la plataforma."""
    invoiceId: ID
}

"""
Factura generada por el sistema de billing interno.
El número de factura (INV-YYYY-NNNNN) lo genera el propio sistema.
"""
type Invoice {
    id: ID!
    created_at: String!
    updated_at: String!
    invoiceNumber: String
    user: User!
    subscription: Subscription
    status: InvoiceStatus!
    subtotal: Float!
    tax: Float!
    total: Float!
    amountPaid: Float!
    amountRemaining: Float!
    currency: Currency!
    dueDate: String
    paidAt: String
    periodStart: String
    periodEnd: String
    description: String
    lineItems: JSON
    isPaid: Boolean!
    isOverdue: Boolean!
    formattedTotal: String!
}

"""
Registro de cada movimiento de dinero.
externalTransactionId referencia la operación en Stripe (PaymentIntent.id).
"""
type Transaction {
    id: ID!
    created_at: String!
    externalTransactionId: String
    user: User
    paymentMethod: PaymentMethod
    subscription: Subscription
    invoice: Invoice
    type: TransactionType!
    status: TransactionStatus!
    amount: Float!
    amountRefunded: Float!
    currency: Currency!
    description: String
    failureReason: String
    metadata: JSON
}



type Notification {
    id: ID!
    created_at: String!
    updated_at: String!
    type: NotificationType!
    title: String!
    message: String! 
    link: String
    read: Boolean!
    user: IdResponse!
    company: Company
}

type Stats {
    total: Int
    active: Int
    expired: Int
    hasDefault: Boolean
    byBrand: JSON
}

type Tokens {
    token: String
    refreshToken: String
}

type UserStats {
    totalUsers: Int!
    notActiveUsers: Int!
    blockedUsers: Int!
    newUsers: Int!
    pendingUsers: Int!
}

type AdminStats {
    users: UserStats!
    schedules: Int!
    polls: Int!
    plans: Int!
    subscriptions: Int!
    transactions: Int!
    notifications: Int!
}

type MonthCount {
    month: String!
    count: Int!
}

type AgeRangeCount {
    range: String!
    count: Int!
}

type MonthAmount {
    month: String!
    amount: Float!
}

type ReportMetrics {
    totalUsers: Int!
    churnedUsers: Int!
    newUsersByMonth: [MonthCount!]!
    churnedUsersByMonth: [MonthCount!]!
    usersByAgeRange: [AgeRangeCount!]!
    """Euros cobrados por la plataforma, descontados los reembolsos. No incluye External Plans."""
    totalRevenue: Float!
    """Lo mismo por mes del cobro."""
    revenueByMonth: [MonthAmount!]!
    """Euros estimados de External Plans según su precio orientativo. Nunca es dinero cobrado."""
    totalEstimatedRevenue: Float!
    """Lo mismo por mes en que empieza cada Subscription Period; los programados no cuentan."""
    estimatedRevenueByMonth: [MonthAmount!]!
    productsSold: Int!
    promotionsApplied: Int!
    promotionsAppliedByMonth: [MonthCount!]!
    subscriptionsByMonth: [MonthCount!]!
    schedulesByMonth: [MonthCount!]!
    transactionsByMonth: [MonthCount!]!
}

type GroupUser {
    standard: [User]
    specialRoles: [User]
}

type ExpoPushToken {
    id: ID!
    token: String!
}
`;
