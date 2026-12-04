"""Authentication endpoints: register, login, current user."""
from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from backend.auth import (
    create_access_token,
    get_admin_email,
    get_current_user,
    hash_password,
    verify_password,
)
from backend.database import get_db
from backend.models import User, UserRole
from backend.schemas import TokenOut, UserLogin, UserOut, UserRegister

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post(
    "/register",
    response_model=TokenOut,
    status_code=status.HTTP_201_CREATED,
    summary="Register a new user account",
)
def register(payload: UserRegister, db: Session = Depends(get_db)) -> TokenOut:
    """Create a USER account and issue a bearer JWT."""
    existing = db.query(User).filter(User.email == payload.email).first()
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account with this email already exists.",
        )

    user = User(
        name=payload.name,
        email=payload.email,
        password_hash=hash_password(payload.password),
        role=UserRole.USER,
        created_at=datetime.now(timezone.utc),
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    token = create_access_token(user)
    return TokenOut(access_token=token, user=UserOut.model_validate(user))


@router.post(
    "/login",
    response_model=TokenOut,
    summary="Log in with email (or admin username) and password",
)
def login(payload: UserLogin, db: Session = Depends(get_db)) -> TokenOut:
    """Verify credentials and return a bearer JWT."""
    identifier = payload.email
    lookup_email = identifier if "@" in identifier else get_admin_email()

    user = db.query(User).filter(User.email == lookup_email).first()
    if user is None and "@" not in identifier:
        # Only match bare username to the seeded admin account
        user = None

    if user is None or not verify_password(payload.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password.",
        )

    # Guard against bare non-admin username matching admin email accidentally
    if "@" not in identifier and identifier != user.email.split("@", 1)[0]:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password.",
        )

    token = create_access_token(user)
    return TokenOut(access_token=token, user=UserOut.model_validate(user))


@router.get("/me", response_model=UserOut, summary="Return authenticated user profile")
def me(current_user: User = Depends(get_current_user)) -> UserOut:
    """Return the currently authenticated user's profile."""
    return UserOut.model_validate(current_user)
